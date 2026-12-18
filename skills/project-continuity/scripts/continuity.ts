#!/usr/bin/env bun

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

// The shared estimator lives in this collection's lib/. A copy installed on its own falls back to
// bytes / 3, which agrees with it within a few percent on prose, enough for a review warning.
const { estimateTokens } = (await import("../../../lib/tokens.ts").catch(() => ({
	estimateTokens: (text: string) => Math.ceil(Buffer.byteLength(text) / 3),
}))) as { estimateTokens: (text: string) => number };

type Contract = Readonly<Record<string, readonly [readonly string[], number]>>;

// The number is each file's review threshold in estimated tokens, about 25 per wrapped line.
const CONTRACT: Contract = {
	"README.md": [["Maintenance rules"], 2000],
	"PLAN.md": [
		[
			"Goal",
			"Success conditions",
			"Scope",
			"Product boundaries",
			"Architecture boundaries",
			"Phases",
			"Open planning questions",
		],
		5000,
	],
	"DECISIONS.md": [
		["Binding decisions", "Open decisions", "Superseded decisions"],
		5000,
	],
	"STATUS.md": [
		["Project state", "Next action", "Blockers", "Verification"],
		2500,
	],
	"TESTING.md": [
		[
			"Evidence standard",
			"Fast checks",
			"Full checks",
			"Environment",
			"Known gaps",
		],
		3500,
	],
};

const PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
	"PLAN.md": [
		"Describe the durable end state.",
		"Add observable completion conditions.",
		"Define included work.",
		"Define explicit exclusions.",
	],
	"STATUS.md": [
		"Updated: YYYY-MM-DD",
		"Summarize the current phase and verified project capability.",
		"Name the logical result currently being built.",
		"State one concrete action the active agent can start.",
	],
	"TESTING.md": [
		"Add the smallest useful development commands.",
		"Add milestone or release commands.",
	],
};

function sectionNames(text: string): Set<string> {
	return new Set(
		[...text.matchAll(/^##\s+(.+?)\s*$/gm)]
			.map((match) => match[1]?.trim())
			.filter((value): value is string => Boolean(value)),
	);
}

function sectionContent(text: string, name: string): string {
	const headings = [...text.matchAll(/^##[\t ]+(.+?)[\t ]*\r?$/gm)];
	const index = headings.findIndex((heading) => heading[1] === name);
	const heading = headings[index];
	if (!heading) return "";
	return text
		.slice(heading.index + heading[0].length, headings[index + 1]?.index)
		.trim();
}

async function validateStatus(state: string, text: string): Promise<string[]> {
	const errors: string[] = [];
	const found = sectionNames(text);
	if (found.has("Active tasks")) {
		const tasks = sectionContent(text, "Active tasks");
		if (!tasks)
			errors.push(
				".agents/STATUS.md: Active tasks must describe current work or explicitly state none",
			);
		for (const match of tasks.matchAll(
			/\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g,
		)) {
			const target = match[1] ?? match[2];
			if (!target || /^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(target)) continue;
			try {
				const file = decodeURIComponent(target.split(/[?#]/, 1)[0] ?? "");
				if (
					!(
						await stat(path.resolve(state, file)).catch(() => undefined)
					)?.isFile()
				)
					errors.push(
						`.agents/STATUS.md: local task link is not a file: ${target}`,
					);
			} catch {
				errors.push(`.agents/STATUS.md: invalid local task link: ${target}`);
			}
		}
	} else {
		for (const section of ["Current batch", "In progress"])
			if (!found.has(section))
				errors.push(
					`.agents/STATUS.md: missing section '## ${section}' or use '## Active tasks'`,
				);
	}
	if (!sectionContent(text, "Next action"))
		errors.push(
			".agents/STATUS.md: Next action must contain a concrete task or coordination action",
		);
	return errors;
}

const UPKEEP_LIMIT = 1500;
const UPKEEP_COLUMNS = ["Item", "Version", "Checked", "Check for new", "Note"];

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

function validateUpkeep(text: string): string[] {
	const file = ".agents/UPKEEP.md";
	const lines = text.split(/\r?\n/);
	const header = lines.findIndex(
		(line) =>
			line.trim().startsWith("|") &&
			tableCells(line).join("|") === UPKEEP_COLUMNS.join("|"),
	);
	if (header < 0)
		return [
			`${file}: missing table header '| ${UPKEEP_COLUMNS.join(" | ")} |'`,
		];
	const errors: string[] = [];
	if (
		!/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(lines[header + 1] ?? "")
	)
		errors.push(`${file}: the table header needs a separator row`);
	for (let index = header + 2; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (!line.trim().startsWith("|")) break;
		const cells = tableCells(line);
		const where = `${file}:${index + 1}`;
		if (cells.length !== UPKEEP_COLUMNS.length) {
			errors.push(
				`${where}: row has ${cells.length} cells, expected ${UPKEEP_COLUMNS.length}`,
			);
			continue;
		}
		for (let at = 0; at < 4; at++)
			if (!cells[at]) errors.push(`${where}: '${UPKEEP_COLUMNS[at]}' is empty`);
		const checked = cells[2] ?? "";
		if (checked && !isDate(checked))
			errors.push(`${where}: Checked '${checked}' is not a YYYY-MM-DD date`);
	}
	return errors;
}

const LEDGER_LIMIT = 4000;
const LEDGER_STATUSES = ["active", "blocked", "complete", "dropped"];

function overLimit(file: string, tokens: number, limit: number): string {
	return `${file}: ~${tokens.toLocaleString("en-US")} tokens exceeds the ${limit.toLocaleString("en-US")}-token review threshold; remove stale or misplaced detail when safe`;
}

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

function datedHeadings(file: string, text: string): string[] {
	const dated = proseLines(text).filter(({ line }) =>
		/^\s{0,3}#{1,6}\s.*\b\d{4}-\d{2}-\d{2}\b/.test(line),
	);
	if (dated.length < 2) return [];
	return [
		`${file}: ${dated.length} headings carry a date (first at line ${dated[0]?.number}); records hold current state, so rewrite them as one current section and leave history to git`,
	];
}

function supersededBindingRows(text: string): string[] {
	const file = ".agents/DECISIONS.md";
	const lines = proseLines(text);
	const start = lines.findIndex(({ line }) =>
		/^##[\t ]+Binding decisions[\t ]*$/.test(line),
	);
	if (start < 0) return [];
	const rows: number[] = [];
	for (let index = start + 1; index < lines.length; index++) {
		const line = lines[index]?.line ?? "";
		if (/^##?[\t ]/.test(line)) break;
		const row = line.trim().startsWith("|");
		// Decisions are table rows or list items.
		if (!row && !/^\s*(?:[-*+]|\d+[.)])\s/.test(line)) continue;
		const next = lines[index + 1]?.line ?? "";
		const separator = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
		// A header row is the one directly above a separator row.
		if (row && (separator.test(line) || separator.test(next))) continue;
		if (/superseded/i.test(line)) rows.push(lines[index]?.number ?? 0);
	}
	if (rows.length === 0) return [];
	return [
		`${file}: ${rows.length} row${rows.length === 1 ? "" : "s"} under Binding decisions marked superseded (line ${rows.join(", ")}); move ${rows.length === 1 ? "it" : "them"} under Superseded decisions, one line each`,
	];
}

async function ledgerFiles(state: string): Promise<string[]> {
	const work = path.join(state, "work");
	const entries = await readdir(work, { withFileTypes: true }).catch(() => []);
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => entry.name)
		.sort();
}

async function validateLedger(
	state: string,
	name: string,
): Promise<{ errors: string[]; warnings: string[] }> {
	const file = `.agents/work/${name}`;
	const text = await readFile(path.join(state, "work", name), "utf8");
	const errors: string[] = [];
	const warnings: string[] = [];
	const status = /^Status:[\t ]*(.*?)[\t ]*\r?$/m.exec(text)?.[1];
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

async function validateUpkeepFile(
	state: string,
): Promise<{ errors: string[]; warnings: string[] } | undefined> {
	const upkeepPath = path.join(state, "UPKEEP.md");
	if (!existsSync(upkeepPath)) return undefined;
	const text = await readFile(upkeepPath, "utf8");
	const tokens = estimateTokens(text);
	return {
		errors: validateUpkeep(text),
		warnings:
			tokens > UPKEEP_LIMIT
				? [
						`.agents/UPKEEP.md: ~${tokens.toLocaleString("en-US")} tokens exceeds the ${UPKEEP_LIMIT.toLocaleString("en-US")}-token review threshold; keep only items an agent could miss`,
					]
				: [],
	};
}

async function validate(
	root: string,
): Promise<{ errors: string[]; warnings: string[] }> {
	const state = path.join(root, ".agents");
	const ledgers = await ledgerFiles(state);
	const upkeep = await validateUpkeepFile(state);
	// Upkeep and ledger results come after the project records' in the report.
	const tailErrors: string[] = [...(upkeep?.errors ?? [])];
	const tailWarnings: string[] = [...(upkeep?.warnings ?? [])];
	for (const name of ledgers) {
		const result = await validateLedger(state, name);
		tailErrors.push(...result.errors);
		tailWarnings.push(...result.warnings);
	}
	// Ledgers or an upkeep table without project records are a standalone layout: check them alone.
	if (
		(ledgers.length > 0 || upkeep) &&
		!Object.keys(CONTRACT).some((name) => existsSync(path.join(state, name)))
	)
		return { errors: tailErrors, warnings: tailWarnings };

	const errors: string[] = [];
	const warnings: string[] = [];
	if (!existsSync(path.join(root, "AGENTS.md")))
		errors.push("missing repository-root AGENTS.md");

	for (const [name, [required, limit]] of Object.entries(CONTRACT)) {
		const filePath = path.join(state, name);
		if (!existsSync(filePath)) {
			errors.push(`missing .agents/${name}`);
			continue;
		}
		const text = await readFile(filePath, "utf8");
		const found = sectionNames(text);
		for (const section of required) {
			if (!found.has(section))
				errors.push(`.agents/${name}: missing section '## ${section}'`);
		}
		const tokens = estimateTokens(text);
		if (tokens > limit)
			warnings.push(overLimit(`.agents/${name}`, tokens, limit));
		if (name === "STATUS.md")
			warnings.push(...datedHeadings(`.agents/${name}`, text));
		if (name === "DECISIONS.md") warnings.push(...supersededBindingRows(text));
		for (const placeholder of PLACEHOLDERS[name] ?? []) {
			if (text.includes(placeholder))
				errors.push(`.agents/${name}: replace scaffold text '${placeholder}'`);
		}
	}

	const statusPath = path.join(state, "STATUS.md");
	if (existsSync(statusPath)) {
		const text = await readFile(statusPath, "utf8");
		errors.push(...(await validateStatus(state, text)));
	}
	return {
		errors: [...errors, ...tailErrors],
		warnings: [...warnings, ...tailWarnings],
	};
}

function printValidation(result: {
	errors: readonly string[];
	warnings: readonly string[];
}): void {
	for (const item of result.errors) console.log(`ERROR: ${item}`);
	for (const item of result.warnings) console.log(`WARNING: ${item}`);
	if (result.errors.length === 0 && result.warnings.length === 0)
		console.log("project continuity files are valid");
}

function projectRootFromArgs(args: readonly string[]): string {
	if (args[0] !== "validate")
		throw new Error("usage: continuity.ts validate --project-root <directory>");
	const index = args.indexOf("--project-root");
	const value = index >= 0 ? args[index + 1] : undefined;
	if (!value) throw new Error("--project-root is required");
	// biome-ignore lint/complexity/useLiteralKeys: The shared TypeScript config requires index-signature access.
	return path.resolve(value.replace(/^~(?=$|\/)/, process.env["HOME"] ?? "~"));
}

async function main(): Promise<number> {
	const root = projectRootFromArgs(process.argv.slice(2));
	if (!(await stat(root).catch(() => undefined))?.isDirectory())
		throw new Error(`project root is not a directory: ${root}`);
	const result = await validate(root);
	printValidation(result);
	return result.errors.length > 0 ? 2 : 0;
}

process.exitCode = await main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	return 2;
});
