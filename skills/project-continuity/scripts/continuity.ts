#!/usr/bin/env bun

import { existsSync } from "node:fs";
import {
	appendFile,
	mkdir,
	readdir,
	readFile,
	realpath,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
	ACTIVE_TASK_ENTRY_LIMIT,
	DECISION_ID,
	LEDGER_LIMIT,
	LEDGER_PLACEHOLDERS,
	LEDGER_SECTIONS,
	LEDGER_STATUSES,
	LEDGER_TEMPLATE,
	LEGACY_UPKEEP_COLUMNS,
	NOT_DECIDED,
	OPEN_SECTIONS,
	POINTER,
	POINTER_SECTION,
	PROJECT_RECORDS,
	UPKEEP_COLUMNS,
	UPKEEP_LIMIT,
	UPKEEP_REQUIRED,
	UPKEEP_STALE_DAYS,
} from "./lib/records.ts";

// The shared estimator lives in this collection's lib/. A copy installed on its own falls back to
// bytes / 3, which agrees with it within a few percent on prose, enough for a review warning.
const { estimateTokens } = (await import("../../../lib/tokens.ts").catch(() => ({
	estimateTokens: (text: string) => Math.ceil(Buffer.byteLength(text) / 3),
}))) as { estimateTokens: (text: string) => number };

type Report = { errors: string[]; warnings: string[] };

const USAGE = `usage: continuity.ts <command> --project-root <directory>

commands:
  validate [--all]            check the records under .agents/; --all lifts the output budget
  init [RECORD...] [--ledger NAME]
                              create .agents/README.md, the AGENTS.md pointer, and CLAUDE.md,
                              plus each named project record (PLAN, DECISIONS, STATUS, TESTING)
                              and a ledger at .agents/work/NAME.md; never overwrites`

// Lines outside fenced code blocks, with their 1-based line numbers.
function proseLines(text: string): { line: string; number: number }[] {
	const result: { line: string; number: number }[] = [];
	let fence = "";
	text.split(/\r?\n/).forEach((line, index) => {
		const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (marker && (!fence || marker.startsWith(fence))) {
			fence = fence ? "" : marker;
			return;
		}
		if (!fence) result.push({ line, number: index + 1 });
	});
	return result;
}

function sectionNames(text: string): Set<string> {
	const names = new Set<string>();
	for (const { line } of proseLines(text)) {
		const name = /^##[\t ]+(.+?)[\t ]*$/.exec(line)?.[1];
		if (name) names.add(name);
	}
	return names;
}

/** The prose lines of one `##` section, without its heading. */
function sectionLines(
	text: string,
	name: string,
): { line: string; number: number }[] {
	const lines = proseLines(text);
	const start = lines.findIndex(
		({ line }) => /^##[\t ]+(.+?)[\t ]*$/.exec(line)?.[1] === name,
	);
	if (start < 0) return [];
	const end = lines.findIndex(
		({ line }, index) => index > start && /^##?[\t ]/.test(line),
	);
	return lines.slice(start + 1, end < 0 ? undefined : end);
}

function sectionText(text: string, name: string): string {
	return sectionLines(text, name)
		.map(({ line }) => line)
		.join("\n")
		.trim();
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** List items and table body rows of a section, each with its continuation lines. */
function sectionEntries(
	text: string,
	name: string,
): { text: string; number: number; lines: number; row: boolean }[] {
	const lines = sectionLines(text, name);
	const entries: { text: string; number: number; lines: number; row: boolean }[] =
		[];
	for (let index = 0; index < lines.length; index++) {
		const { line, number } = lines[index] ?? { line: "", number: 0 };
		if (line.trim().startsWith("|")) {
			const next = lines[index + 1]?.line ?? "";
			// A header row is the one directly above a separator row.
			if (TABLE_SEPARATOR.test(line) || TABLE_SEPARATOR.test(next)) continue;
			entries.push({ text: line, number, lines: 1, row: true });
		} else if (LIST_ITEM.test(line) && !/^\s{2,}/.test(line)) {
			entries.push({ text: line, number, lines: 1, row: false });
		} else if (line.trim() && entries.length > 0 && !entries.at(-1)?.row) {
			const last = entries.at(-1);
			if (last) {
				last.text += `\n${line}`;
				last.lines++;
			}
		}
	}
	return entries;
}

/** Local targets of inline Markdown links outside code, without anchors or queries. */
function localLinks(text: string): { target: string; number: number }[] {
	const links: { target: string; number: number }[] = [];
	for (const { line, number } of proseLines(text)) {
		for (const match of line.matchAll(
			/\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g,
		)) {
			const target = match[1] ?? match[2];
			if (!target || /^(?:[a-z][a-z\d+.-]*:|#|\/)/i.test(target)) continue;
			links.push({ target, number });
		}
	}
	return links;
}

function decodeTarget(target: string): string | undefined {
	try {
		return decodeURIComponent(target.split(/[?#]/, 1)[0] ?? "");
	} catch {
		return undefined;
	}
}

async function brokenLinks(file: string, text: string, root: string) {
	const errors: string[] = [];
	for (const { target, number } of localLinks(text)) {
		const decoded = decodeTarget(target);
		const resolved =
			decoded === undefined
				? undefined
				: path.resolve(path.dirname(path.join(root, file)), decoded);
		if (!resolved || !existsSync(resolved))
			errors.push(`${file}:${number}: local link does not resolve: ${target}`);
	}
	return errors;
}

function tableCells(line: string): string[] {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/(?<!\\)\|$/, "")
		.split(/(?<!\\)\|/)
		.map((cell) => cell.trim());
}

function isDate(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const date = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function daysSince(value: string): number {
	return Math.floor(
		(Date.now() - new Date(`${value}T00:00:00Z`).getTime()) / 86_400_000,
	);
}

function overLimit(file: string, tokens: number, limit: number): string {
	return `${file}: ~${tokens.toLocaleString("en-US")} tokens exceeds the ${limit.toLocaleString("en-US")}-token review threshold; remove stale or misplaced detail when safe`;
}

function datedHeadings(file: string, text: string): string[] {
	const dated = proseLines(text).filter(({ line }) =>
		/^\s{0,3}#{1,6}\s.*\b\d{4}-\d{2}-\d{2}\b/.test(line),
	);
	if (dated.length < 2) return [];
	return [
		`${file}: ${dated.length} headings carry a date (first at line ${dated[0]?.number}); records hold current state, so rewrite them as one current section and leave history to git`,
	];
}

function plural(count: number, word: string, many = `${word}s`): string {
	return `${count} ${count === 1 ? word : many}`;
}

/** Lines that still say "Not decided" outside the sections meant for open questions. */
function undecided(file: string, text: string): string[] {
	let section = "";
	const lines: number[] = [];
	for (const { line, number } of proseLines(text)) {
		const heading = /^##[\t ]+(.+?)[\t ]*$/.exec(line)?.[1];
		if (heading) section = heading;
		else if (line.includes(NOT_DECIDED) && !OPEN_SECTIONS.includes(section))
			lines.push(number);
	}
	if (lines.length === 0) return [];
	return [
		`${file}: ${plural(lines.length, "line")} outside the open-question sections ${lines.length === 1 ? "says" : "say"} "${NOT_DECIDED.replace(/;$/, "")}" (line ${lines.join(", ")}); the plan is not agreed until they hold confirmed content`,
	];
}

function decisionId(entry: { text: string }): string | undefined {
	const id = DECISION_ID.exec(
		entry.text.replace(LIST_ITEM, "").replace(/^\*\*/, ""),
	)?.[0];
	return id && isDate(id.slice(0, 10)) ? id : undefined;
}

function validateDecisions(text: string): string[] {
	const file = ".agents/DECISIONS.md";
	const warnings: string[] = [];
	const notNone = (entry: { text: string }) =>
		!/^\s*(?:[-*+]|\d+[.)])\s+none\b/i.test(entry.text);
	const binding = sectionEntries(text, "Binding decisions").filter(notNone);
	const replaced = sectionEntries(text, "Superseded decisions").filter(notNone);
	const all = [...binding, ...replaced];
	const lines = (entries: { number: number }[]) =>
		entries.map((entry) => entry.number).join(", ");
	// A marker, not any mention: a decision about superseding may use the word.
	const superseded = binding.filter((entry) => /\bsuperseded by\b|[([]superseded[)\]]/i.test(entry.text));
	if (superseded.length > 0)
		warnings.push(
			`${file}: ${plural(superseded.length, "row")} under Binding decisions marked superseded (line ${lines(superseded)}); move ${superseded.length === 1 ? "it" : "them"} under Superseded decisions, one line each`,
		);
	const unnamed = all.filter((entry) => entry.row || !decisionId(entry));
	if (unnamed.length > 0)
		warnings.push(
			`${file}: ${plural(unnamed.length, "decision")} not written as '- YYYY-MM-DD-slug: ...' with a real date (line ${lines(unnamed)}); if this is an older layout, ask the user before converting it`,
		);
	const wrapped = all.filter((entry) => entry.lines > 1);
	if (wrapped.length > 0)
		warnings.push(
			`${file}: ${plural(wrapped.length, "decision")} ${wrapped.length === 1 ? "spans" : "span"} more than one line (line ${lines(wrapped)}); keep each on one line so grep returns it whole`,
		);
	const seen = new Map<string, number[]>();
	for (const entry of all) {
		const id = decisionId(entry);
		if (id) seen.set(id, [...(seen.get(id) ?? []), entry.number]);
	}
	for (const [id, at] of seen)
		if (at.length > 1)
			warnings.push(
				`${file}: decision ID ${id} is used more than once (line ${at.join(", ")}); give each decision its own slug`,
			);
	return warnings;
}

async function ledgerFiles(state: string): Promise<string[]> {
	const work = path.join(state, "work");
	const entries = await readdir(work, { withFileTypes: true }).catch(() => []);
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => entry.name)
		.sort();
}

function ledgerStatus(text: string): string | undefined {
	for (const { line } of proseLines(text)) {
		const status = /^Status:[\t ]*(.*?)[\t ]*$/.exec(line)?.[1];
		if (status !== undefined) return status;
	}
	return undefined;
}

function validateLedger(name: string, text: string): Report {
	const file = `.agents/work/${name}`;
	const errors: string[] = [];
	const warnings: string[] = [];
	const status = ledgerStatus(text);
	if (status === undefined)
		errors.push(
			`${file}: missing 'Status:' line; use exactly one of ${LEDGER_STATUSES.join(", ")}`,
		);
	else if (!LEDGER_STATUSES.includes(status))
		errors.push(
			`${file}: Status '${status}' is not exactly one of ${LEDGER_STATUSES.join(", ")}; put any qualifier in Current state`,
		);
	else if (status === "complete" || status === "dropped")
		warnings.push(
			`${file}: Status is ${status} but the ledger is still in work/; retire it to .agents/archive/`,
		);
	const found = proseLines(text)
		.map(({ line }) => /^##[\t ]+(.+?)[\t ]*$/.exec(line)?.[1])
		.filter((heading): heading is string => LEDGER_SECTIONS.includes(heading ?? ""));
	const missing = LEDGER_SECTIONS.filter((section) => !found.includes(section));
	if (missing.length > 0)
		errors.push(
			`${file}: missing ${missing.map((section) => `'## ${section}'`).join(", ")}; ledgers keep the template's sections`,
		);
	else if (found.join("|") !== LEDGER_SECTIONS.join("|"))
		errors.push(
			`${file}: sections out of the template's order (${LEDGER_SECTIONS.join(", ")})`,
		);
	for (const placeholder of new Set(LEDGER_PLACEHOLDERS))
		if (text.includes(placeholder))
			errors.push(`${file}: replace template text '${placeholder}'`);
	const tokens = estimateTokens(text);
	if (tokens > LEDGER_LIMIT)
		warnings.push(overLimit(file, tokens, LEDGER_LIMIT));
	warnings.push(...datedHeadings(file, text), ...undecided(file, text));
	return { errors, warnings };
}

function daysUntil(value: string): number {
	return -daysSince(value);
}

function validateUpkeep(text: string, root: string): Report {
	const file = ".agents/UPKEEP.md";
	const lines = text.split(/\r?\n/);
	const find = (columns: readonly string[]) =>
		lines.findIndex(
			(line) =>
				line.trim().startsWith("|") &&
				tableCells(line).join("|") === columns.join("|"),
		);
	let header = find(UPKEEP_COLUMNS);
	let columns = UPKEEP_COLUMNS;
	const errors: string[] = [];
	const warnings: string[] = [];
	if (header < 0) {
		header = find(LEGACY_UPKEEP_COLUMNS);
		columns = LEGACY_UPKEEP_COLUMNS;
		if (header < 0)
			return {
				errors: [
					`${file}: missing table header '| ${UPKEEP_COLUMNS.join(" | ")} |'`,
				],
				warnings,
			};
		warnings.push(
			`${file}: older table layout without a Path column; ask the user before converting it to '| ${UPKEEP_COLUMNS.join(" | ")} |'`,
		);
	}
	if (
		!lines
			.slice(0, header)
			.some((line) => !line.trim().startsWith("#") && /`[^`]+`/.test(line))
	)
		warnings.push(
			`${file}: no line above the table names the package manager's outdated and audit commands, such as \`npm outdated\` and \`npm audit\`; add one so pinned packages get reviewed too`,
		);
	if (!TABLE_SEPARATOR.test(lines[header + 1] ?? ""))
		errors.push(`${file}: the table header needs a separator row`);
	const at = (name: string) => columns.indexOf(name);
	let ended = false;
	for (let index = header + 2; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const where = `${file}:${index + 1}`;
		if (!line.trim().startsWith("|")) {
			ended = true;
			continue;
		}
		if (ended) {
			errors.push(
				`${where}: table row after the table ended; keep every row in one table with no blank lines`,
			);
			break;
		}
		const cells = tableCells(line);
		if (cells.length !== columns.length) {
			errors.push(
				`${where}: row has ${cells.length} cells, expected ${columns.length}`,
			);
			continue;
		}
		for (const name of UPKEEP_REQUIRED)
			if (!cells[at(name)]) errors.push(`${where}: '${name}' is empty`);
		const checked = cells[at("Checked")] ?? "";
		if (checked && !isDate(checked))
			errors.push(`${where}: Checked '${checked}' is not a YYYY-MM-DD date`);
		else if (checked && daysSince(checked) > UPKEEP_STALE_DAYS)
			warnings.push(
				`${where}: Checked ${checked} is ${daysSince(checked)} days old; check it again as references/upkeep.md describes`,
			);
		for (const [date] of (cells[at("Version")] ?? "").matchAll(
			/\b\d{4}-\d{2}-\d{2}\b/g,
		)) {
			if (!isDate(date)) continue;
			const days = daysUntil(date);
			if (days < 0)
				warnings.push(
					`${where}: the date ${date} in Version has passed; act on it or update the row`,
				);
			else if (days <= UPKEEP_STALE_DAYS)
				warnings.push(
					`${where}: the date ${date} in Version is ${plural(days, "day")} away; plan for it`,
				);
		}
		const paths = at("Path") < 0 ? "" : (cells[at("Path")] ?? "");
		for (const item of paths.split(",")) {
			const local = item.trim().replace(/^`|`$/g, "");
			if (local && !existsSync(path.resolve(root, local)))
				errors.push(`${where}: Path '${local}' does not exist`);
		}
	}
	const tokens = estimateTokens(text);
	if (tokens > UPKEEP_LIMIT)
		warnings.push(
			`${file}: ~${tokens.toLocaleString("en-US")} tokens exceeds the ${UPKEEP_LIMIT.toLocaleString("en-US")}-token review threshold; keep only items an agent could miss`,
		);
	return { errors, warnings };
}

function validateStatus(
	text: string,
	ledgers: ReadonlyMap<string, string | undefined>,
): Report {
	const file = ".agents/STATUS.md";
	const errors: string[] = [];
	const warnings: string[] = [];
	const found = sectionNames(text);
	const open = [...ledgers]
		.filter(([, status]) => status === "active" || status === "blocked")
		.map(([name]) => name);
	if (found.has("Active tasks")) {
		if (!sectionText(text, "Active tasks"))
			errors.push(
				`${file}: Active tasks must describe current work or explicitly state none`,
			);
		const linked = new Set(
			localLinks(sectionText(text, "Active tasks")).map(({ target }) =>
				path.normalize(decodeTarget(target) ?? ""),
			),
		);
		for (const name of open)
			if (!linked.has(path.join("work", name)))
				errors.push(
					`${file}: Active tasks does not link the ${ledgers.get(name)} ledger work/${name}`,
				);
		const long = sectionEntries(text, "Active tasks").filter(
			(entry) =>
				entry.lines > 1 || estimateTokens(entry.text) > ACTIVE_TASK_ENTRY_LIMIT,
		);
		if (long.length > 0)
			warnings.push(
				`${file}: ${plural(long.length, "Active tasks entry", "Active tasks entries")} ${long.length === 1 ? "is" : "are"} longer than one line (line ${long.map((entry) => entry.number).join(", ")}); keep the link, owner, and status, and leave the rest to the ledger`,
			);
	} else if (open.length > 0) {
		errors.push(
			`${file}: ${plural(open.length, "open ledger")} in work/; replace Current batch and In progress with '## Active tasks' linking each`,
		);
	} else {
		for (const section of ["Current batch", "In progress"])
			if (!found.has(section))
				errors.push(
					`${file}: missing section '## ${section}' or use '## Active tasks'`,
				);
	}
	if (!sectionText(text, "Next action"))
		errors.push(
			`${file}: Next action must contain a concrete task or coordination action`,
		);
	return { errors, warnings };
}

function gitIgnores(root: string, file: string): boolean {
	const result = Bun.spawnSync(["git", "check-ignore", "-q", file], {
		cwd: root,
		stdout: "ignore",
		stderr: "ignore",
	});
	return result.exitCode === 0;
}

async function importsAgents(root: string): Promise<boolean> {
	const claudePath = path.join(root, "CLAUDE.md");
	const agentsPath = path.join(root, "AGENTS.md");
	if (!existsSync(claudePath)) return true;
	if (
		existsSync(agentsPath) &&
		(await realpath(claudePath)) === (await realpath(agentsPath))
	)
		return true;
	return /^@AGENTS\.md\s*$/m.test(await readFile(claudePath, "utf8"));
}

async function validate(root: string): Promise<Report> {
	const state = path.join(root, ".agents");
	const errors: string[] = [];
	const warnings: string[] = [];
	const tail: Report = { errors: [], warnings: [] };
	const present = Object.keys(PROJECT_RECORDS).filter((name) =>
		existsSync(path.join(state, name)),
	);
	const ledgers = new Map<string, string | undefined>();
	const ledgerNames = await ledgerFiles(state);
	const upkeepPath = path.join(state, "UPKEEP.md");
	const records = [
		...present,
		...ledgerNames.map((name) => `work/${name}`),
		...(existsSync(upkeepPath) ? ["UPKEEP.md"] : []),
	];
	if (records.length === 0) return { errors, warnings };

	const agentsPath = path.join(root, "AGENTS.md");
	if (!existsSync(agentsPath))
		errors.push(
			"missing repository-root AGENTS.md; it must point models to .agents/README.md (`continuity.ts init` writes the section)",
		);
	else if (!POINTER.test(await readFile(agentsPath, "utf8")))
		errors.push(
			"AGENTS.md does not point to .agents/README.md; add the Project records section that `continuity.ts init` writes",
		);
	if (!present.includes("README.md"))
		errors.push(
			"missing .agents/README.md; it tells models without the skill how to read and keep the records (`continuity.ts init` writes it)",
		);
	if (!(await importsAgents(root)))
		warnings.push(
			"CLAUDE.md does not import AGENTS.md; add a line '@AGENTS.md' so Claude Code reads the pointer",
		);
	const ignored = records.find((name) => gitIgnores(root, `.agents/${name}`));
	if (ignored)
		warnings.push(
			`git ignores .agents/${ignored}; records are tracked unless the user chose not to track them`,
		);

	for (const name of ledgerNames) {
		const file = `.agents/work/${name}`;
		const text = await readFile(path.join(state, "work", name), "utf8");
		ledgers.set(name, ledgerStatus(text));
		const result = validateLedger(name, text);
		tail.errors.push(...result.errors, ...(await brokenLinks(file, text, root)));
		tail.warnings.push(...result.warnings);
	}
	if (existsSync(upkeepPath)) {
		const result = validateUpkeep(await readFile(upkeepPath, "utf8"), root);
		tail.errors.push(...result.errors);
		tail.warnings.push(...result.warnings);
	}

	// Each project record exists once the project needs it, so only the present ones are checked.
	for (const name of present) {
		const spec = PROJECT_RECORDS[name as keyof typeof PROJECT_RECORDS];
		if (!spec) continue;
		const file = `.agents/${name}`;
		const text = await readFile(path.join(state, name), "utf8");
		const found = sectionNames(text);
		for (const section of spec.sections)
			if (!found.has(section))
				errors.push(`${file}: missing section '## ${section}'`);
		for (const placeholder of spec.placeholders)
			if (text.includes(placeholder))
				errors.push(`${file}: replace scaffold text '${placeholder}'`);
		errors.push(...(await brokenLinks(file, text, root)));
		const tokens = estimateTokens(text);
		if (tokens > spec.limit) warnings.push(overLimit(file, tokens, spec.limit));
		if (name !== "README.md") warnings.push(...undecided(file, text));
		if (name === "STATUS.md") {
			const result = validateStatus(text, ledgers);
			errors.push(...result.errors);
			warnings.push(...result.warnings, ...datedHeadings(file, text));
		}
		if (name === "DECISIONS.md") warnings.push(...validateDecisions(text));
	}

	// Upkeep and ledger results come after the project records' in the report.
	return {
		errors: [...errors, ...tail.errors],
		warnings: [...warnings, ...tail.warnings],
	};
}

async function writeIfMissing(filePath: string, content: string) {
	if (existsSync(filePath)) return false;
	await mkdir(path.dirname(filePath), { recursive: true });
	await writeFile(filePath, content, "utf8");
	return true;
}

function recordName(value: string): string {
	const name = `${value.replace(/\.md$/i, "").toUpperCase()}.md`;
	if (!(name in PROJECT_RECORDS))
		throw new Error(
			`unknown record '${value}'; use ${Object.keys(PROJECT_RECORDS)
				.map((key) => key.replace(/\.md$/, ""))
				.join(", ")}`,
		);
	return name;
}

async function init(
	root: string,
	names: readonly string[],
	ledger: string | undefined,
): Promise<void> {
	const created: string[] = [];
	for (const name of new Set(["README.md", ...names.map(recordName)])) {
		const spec = PROJECT_RECORDS[name as keyof typeof PROJECT_RECORDS];
		const filePath = path.join(root, ".agents", name);
		if (spec && (await writeIfMissing(filePath, spec.template)))
			created.push(path.relative(root, filePath));
	}
	if (ledger !== undefined) {
		if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(ledger))
			throw new Error(
				`ledger name '${ledger}' must be lowercase words joined by hyphens`,
			);
		const filePath = path.join(root, ".agents", "work", `${ledger}.md`);
		if (await writeIfMissing(filePath, LEDGER_TEMPLATE))
			created.push(path.relative(root, filePath));
	}

	const agentsPath = path.join(root, "AGENTS.md");
	if (
		await writeIfMissing(
			agentsPath,
			`# Repository agent instructions\n\n${POINTER_SECTION}`,
		)
	)
		created.push("AGENTS.md");
	else if (!POINTER.test(await readFile(agentsPath, "utf8"))) {
		const text = await readFile(agentsPath, "utf8");
		await appendFile(
			agentsPath,
			`${text.endsWith("\n") ? "" : "\n"}\n${POINTER_SECTION}`,
		);
		console.log(
			"added the Project records section to AGENTS.md; check it agrees with the rules already there",
		);
	}

	// Claude Code reads CLAUDE.md, not AGENTS.md; an import keeps one shared file.
	const claudePath = path.join(root, "CLAUDE.md");
	if (await writeIfMissing(claudePath, "@AGENTS.md\n")) created.push("CLAUDE.md");
	else if (!(await importsAgents(root)))
		console.log(
			`NOTICE: add a line containing @AGENTS.md to ${claudePath} so it shares the repository instructions.`,
		);

	if (gitIgnores(root, ".agents/README.md"))
		console.log(
			"NOTICE: git ignores .agents/; records are tracked unless the user chose otherwise, so ask before leaving them ignored.",
		);

	if (created.length === 0)
		console.log("no files created; existing content was preserved");
	else {
		console.log("created:");
		for (const item of created) console.log(`  ${item}`);
	}
}

function parseArgs(args: readonly string[]): {
	command: string;
	root: string;
	names: string[];
	ledger: string | undefined;
	all: boolean;
} {
	const command = args[0] ?? "";
	if (command !== "validate" && command !== "init") throw new Error(USAGE);
	let root: string | undefined;
	let ledger: string | undefined;
	let all = false;
	const names: string[] = [];
	for (let index = 1; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--project-root") root = args[++index];
		else if (arg === "--ledger" && command === "init") ledger = args[++index];
		else if (arg === "--all" && command === "validate") all = true;
		else if (!arg.startsWith("--") && command === "init") names.push(arg);
		else throw new Error(`unexpected argument '${arg}'\n\n${USAGE}`);
	}
	if (!root) throw new Error(`--project-root is required\n\n${USAGE}`);
	if (ledger === "") throw new Error("--ledger needs a name");
	return {
		command,
		root: path.resolve(root.replace(/^~(?=$|[\\/])/, homedir())),
		names,
		ledger,
		all,
	};
}

// Output goes back to an agent, so it stops at whole lines within this many tokens unless --all.
const OUTPUT_LIMIT = 2000;

async function main(): Promise<number> {
	const { command, root, names, ledger, all } = parseArgs(process.argv.slice(2));
	if (!(await stat(root).catch(() => undefined))?.isDirectory())
		throw new Error(`project root is not a directory: ${root}`);
	if (command === "init") {
		await init(root, names, ledger);
		return 0;
	}
	const result = await validate(root);
	const lines = [
		...result.errors.map((item) => `ERROR: ${item}`),
		...result.warnings.map((item) => `WARNING: ${item}`),
	];
	let used = 0;
	let shown = 0;
	for (const line of lines) {
		used += estimateTokens(line);
		if (!all && used > OUTPUT_LIMIT) break;
		console.log(line);
		shown++;
	}
	if (shown < lines.length) {
		const errors = Math.max(0, result.errors.length - shown);
		const warnings = lines.length - shown - errors;
		console.log(
			`TRUNCATED: ${plural(errors, "more error", "more errors")} and ${plural(warnings, "more warning", "more warnings")}; rerun with --all to print every line.`,
		);
	}
	if (lines.length === 0) console.log("project continuity files are valid");
	return result.errors.length > 0 ? 2 : 0;
}

process.exitCode = await main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	return 2;
});
