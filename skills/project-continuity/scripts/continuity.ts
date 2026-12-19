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
	LEDGER_STATUSES,
	LEGACY_UPKEEP_COLUMNS,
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
  validate  check the records under .agents/
  init      create the missing project records, the AGENTS.md pointer, and CLAUDE.md`;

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

function validateDecisions(text: string): string[] {
	const file = ".agents/DECISIONS.md";
	const warnings: string[] = [];
	const entries = sectionEntries(text, "Binding decisions").filter(
		(entry) => !/^\s*(?:[-*+]|\d+[.)])\s+none\b/i.test(entry.text),
	);
	const superseded = entries.filter((entry) => /superseded/i.test(entry.text));
	if (superseded.length > 0)
		warnings.push(
			`${file}: ${superseded.length} row${superseded.length === 1 ? "" : "s"} under Binding decisions marked superseded (line ${superseded.map((entry) => entry.number).join(", ")}); move ${superseded.length === 1 ? "it" : "them"} under Superseded decisions, one line each`,
		);
	const unnamed = entries.filter(
		(entry) =>
			entry.row ||
			!DECISION_ID.test(entry.text.replace(LIST_ITEM, "").replace(/^\*\*/, "")),
	);
	if (unnamed.length > 0)
		warnings.push(
			`${file}: ${unnamed.length} binding decision${unnamed.length === 1 ? "" : "s"} not written as '- YYYY-MM-DD-slug: ...' (line ${unnamed.map((entry) => entry.number).join(", ")}); if this is an older layout, ask the user before converting it`,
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
	return /^Status:[\t ]*(.*?)[\t ]*\r?$/m.exec(text)?.[1];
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
	const tokens = estimateTokens(text);
	if (tokens > LEDGER_LIMIT)
		warnings.push(overLimit(file, tokens, LEDGER_LIMIT));
	warnings.push(...datedHeadings(file, text));
	return { errors, warnings };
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
	if (!TABLE_SEPARATOR.test(lines[header + 1] ?? ""))
		errors.push(`${file}: the table header needs a separator row`);
	const at = (name: string) => columns.indexOf(name);
	for (let index = header + 2; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (!line.trim().startsWith("|")) break;
		const cells = tableCells(line);
		const where = `${file}:${index + 1}`;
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
				`${file}: ${long.length} Active tasks entr${long.length === 1 ? "y is" : "ies are"} longer than one line (line ${long.map((entry) => entry.number).join(", ")}); keep the link, owner, and status, and leave the rest to the ledger`,
			);
	} else if (open.length > 0) {
		errors.push(
			`${file}: ${open.length} open ledger${open.length === 1 ? "" : "s"} in work/; replace Current batch and In progress with '## Active tasks' linking each`,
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
	if (present.length === 0 && ledgerNames.length === 0 && !existsSync(upkeepPath))
		return { errors, warnings };

	const agentsPath = path.join(root, "AGENTS.md");
	if (!existsSync(agentsPath))
		errors.push(
			"missing repository-root AGENTS.md; it must point models to .agents/ (`continuity.ts init` writes the section)",
		);
	else if (!POINTER.test(await readFile(agentsPath, "utf8")))
		errors.push(
			"AGENTS.md does not point to .agents/; add the Project records section that `continuity.ts init` writes",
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
		const text = await readFile(upkeepPath, "utf8");
		const result = validateUpkeep(text, root);
		tail.errors.push(...result.errors);
		tail.warnings.push(...result.warnings);
	}

	// Ledgers or an upkeep table without project records are a standalone layout: check them alone.
	if (present.length > 0)
		for (const [name, spec] of Object.entries(PROJECT_RECORDS)) {
			const file = `.agents/${name}`;
			const filePath = path.join(state, name);
			if (!existsSync(filePath)) {
				errors.push(`missing ${file}`);
				continue;
			}
			const text = await readFile(filePath, "utf8");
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

async function init(root: string): Promise<void> {
	const created: string[] = [];
	for (const [name, spec] of Object.entries(PROJECT_RECORDS)) {
		const filePath = path.join(root, ".agents", name);
		if (await writeIfMissing(filePath, spec.template))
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
	else if (
		(await realpath(claudePath)) !== (await realpath(agentsPath)) &&
		!/^@AGENTS\.md\s*$/m.test(await readFile(claudePath, "utf8"))
	)
		console.log(
			`NOTICE: add a line containing @AGENTS.md to ${claudePath} so it shares the repository instructions.`,
		);

	const ignored = Bun.spawnSync(
		["git", "check-ignore", "-q", ".agents/README.md"],
		{ cwd: root, stdout: "ignore", stderr: "ignore" },
	);
	if (ignored.exitCode === 0)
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

function parseArgs(args: readonly string[]): { command: string; root: string } {
	const command = args[0] ?? "";
	if (command !== "validate" && command !== "init") throw new Error(USAGE);
	const index = args.indexOf("--project-root");
	const value = index >= 0 ? args[index + 1] : undefined;
	if (!value) throw new Error(`--project-root is required\n\n${USAGE}`);
	return {
		command,
		root: path.resolve(value.replace(/^~(?=$|[\\/])/, homedir())),
	};
}

async function main(): Promise<number> {
	const { command, root } = parseArgs(process.argv.slice(2));
	if (!(await stat(root).catch(() => undefined))?.isDirectory())
		throw new Error(`project root is not a directory: ${root}`);
	if (command === "init") {
		await init(root);
		return 0;
	}
	const result = await validate(root);
	for (const item of result.errors) console.log(`ERROR: ${item}`);
	for (const item of result.warnings) console.log(`WARNING: ${item}`);
	if (result.errors.length === 0 && result.warnings.length === 0)
		console.log("project continuity files are valid");
	return result.errors.length > 0 ? 2 : 0;
}

process.exitCode = await main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	return 2;
});
