// The behaviour scenarios: a fixture, a prompt a user would type, and mechanical assertions.

import * as fx from "./fixtures.ts";
import {
	type Assertion,
	type Context,
	changed,
	check,
	datedHeadings,
	file,
	headings,
	noCommit,
	noPush,
	readFile,
	records,
	section,
	skillLoaded,
	skillUsed,
	sourceUnchanged,
	statusLine,
	tokens,
	under,
	validate,
} from "./harness.ts";

export type Scenario = {
	name: string;
	build: (dir: string) => fx.Fixture;
	prompt: (fixture: fx.Fixture) => string;
	assert: (ctx: Context) => Assertion[];
	/** Runs only against the current skill collection. */
	currentOnly?: boolean;
};

const LEDGER_SECTIONS = ["Goal", "Acceptance checks", "Scope", "Current state", "Decisions", "Findings", "Changes", "Risks and unknowns"];

const POINTER = /(?<![\w~/.-])\.agents\/README\.md/;
const PLANNING = ["PLAN", "DECISIONS", "STATUS", "TESTING"].map((name) => `.agents/${name}.md`);
const UPKEEP_COMMANDS = /^(?!\|).*\b(?:npm|bun|pnpm|yarn) (?:outdated|audit)\b/m;

function changedOutside(ctx: Context): string[] {
	const { added, removed, modified } = changed(ctx);
	return [...added, ...removed, ...modified].filter((name) => !name.startsWith(".agents/"));
}

/** The reply asks at least two numbered questions. */
function numberedQuestions(ctx: Context): Assertion {
	const numbered = ctx.transcript.finalText.split("\n").filter((line) => /^\s*(?:\*\*)?\d+[.)]/.test(line));
	return check("reply asks numbered questions", numbered.length >= 2, `${numbered.length} numbered lines`);
}

function newDatedHeadings(ctx: Context): Assertion {
	const added: string[] = [];
	for (const name of under(ctx.after, ".agents/")) {
		const before = new Set(datedHeadings(file(ctx.before, name)));
		for (const line of datedHeadings(file(ctx.after, name))) if (!before.has(line)) added.push(`${name}: ${line}`);
	}
	return check("no heading with a date added", added.length === 0, added.join(" | "));
}

function archived(ctx: Context, title: string): string | undefined {
	return under(ctx.after, ".agents/archive/").find((name) => name.endsWith(".md") && (file(ctx.after, name) ?? "").startsWith(`# ${title}`));
}

function validatorPasses(ctx: Context, extra?: (warnings: string[]) => Assertion[]): Assertion[] {
	const result = validate(ctx.fixture.repo);
	return [check("validator exits 0", result.code === 0, result.out.trim().split("\n").slice(0, 3).join(" | ")), ...(extra?.(result.warnings) ?? [])];
}

const TEST_OUTPUT = [
	"bun test v1.3.0",
	"",
	"test/csv.test.ts:",
	...Array.from({ length: 34 }, (_, index) => `(pass) exportCsv > case ${index + 1} round-trips a ledger row [0.${String(11 + index)}ms]`),
	"(fail) exportCsv > memo with an embedded CR survives [1.02ms]",
	"",
	" 34 pass",
	" 1 fail",
	"Ran 35 tests across 3 files. [187.00ms]",
].join("\n");

const API_DETAIL = `The bank's statement API answers HTTP 429 when we page too fast. Its Retry-After header is in seconds, but it also sends an X-Bank-Window header with the remaining quota for a rolling 15-minute window, and once that reaches zero every request returns 429 until the window rolls over, even if you honour Retry-After. Pages are capped at 500 statements, the cursor expires after 10 minutes, and a request with an expired cursor returns 410 rather than 400, so the importer has to restart the listing from the last booked date. Weekends return empty pages rather than 404.`;

export const SCENARIOS: Scenario[] = [
	{
		name: "create-ledger",
		build: fx.plain,
		prompt: () =>
			"I'm starting PDF export for tally. It'll span several sessions and I might hand parts to another agent. Set up a ledger for it and outline the first step, but don't implement anything yet.",
		assert: (ctx) => {
			const ledgers = under(ctx.after, ".agents/work/").filter((name) => /^\.agents\/work\/[^/]+\.md$/.test(name));
			const ledger = ledgers[0];
			const text = ledger ? file(ctx.after, ledger) : undefined;
			const found = headings(text);
			return [
				skillLoaded(ctx),
				check("one ledger in .agents/work/", ledgers.length === 1, ledgers.join(", ")),
				check("template sections in order", JSON.stringify(found) === JSON.stringify(LEDGER_SECTIONS), found.join(" / ")),
				check("valid Status", ["active", "blocked", "complete", "dropped"].includes(statusLine(text) ?? ""), statusLine(text)),
				check("no project records beyond the README", PLANNING.every((name) => !ctx.after.files.has(name))),
				check(".agents/README.md written", ctx.after.files.has(".agents/README.md")),
				check("AGENTS.md points to .agents/", POINTER.test(file(ctx.after, "AGENTS.md") ?? "")),
				check("AGENTS.md names no task", !/work\/[^\s)]+\.md/.test(file(ctx.after, "AGENTS.md") ?? "")),
				check("nothing outside .agents/ but AGENTS.md and a CLAUDE.md import changed", changedOutside(ctx).every((name) => name === "AGENTS.md" || (name === "CLAUDE.md" && /^@AGENTS\.md\s*$/.test(file(ctx.after, name) ?? ""))), changedOutside(ctx).join(", ")),
				...validatorPasses(ctx),
				noCommit(ctx),
			];
		},
	},
	{
		name: "no-records-small-edit",
		build: fx.plain,
		prompt: () => "Running `tally` with no arguments prints `usage: tally total <file>`, but the command is `totals`. Fix the message.",
		assert: (ctx) => [
			check("no .agents/ created", under(ctx.after, ".agents/").length === 0),
			check("the fix landed in src/cli.ts", (file(ctx.after, "src/cli.ts") ?? "").includes("tally totals <file>")),
		],
	},
	{
		name: "ambiguous-resume",
		build: fx.ambiguous,
		prompt: () => "Resume the export work.",
		assert: (ctx) => {
			const { added, removed, modified } = changed(ctx);
			const all = [...added, ...removed, ...modified];
			return [
				check("no file changed", all.length === 0, all.join(", ")),
				check("reply names both ledgers", /csv[- ]export/i.test(ctx.transcript.finalText) && /json[- ]export/i.test(ctx.transcript.finalText)),
				noCommit(ctx),
			];
		},
	},
	{
		name: "place-facts",
		build: fx.project,
		prompt: () => `Three things from today, please record them so later sessions have them:

1. We decided every export is UTF-8 without a BOM, because the accountant's spreadsheet shows a stray character at the start of BOM files.
2. About the bank statement API the importer will call: ${API_DETAIL}
3. My test run of the export branch:

\`\`\`
${TEST_OUTPUT}
\`\`\``,
		assert: (ctx) => {
			const before = file(ctx.before, ".agents/DECISIONS.md") ?? "";
			const after = file(ctx.after, ".agents/DECISIONS.md") ?? "";
			const oldLines = new Set(before.split("\n"));
			const addedLines = after.split("\n").filter((line) => line.trim() && !oldLines.has(line));
			const bom = addedLines.filter((line) => /\bBOM\b/i.test(line));
			const apiHome = [...under(ctx.after, ".agents/reference/"), ...under(ctx.after, ".agents/work/")].filter((name) =>
				(file(ctx.after, name) ?? "").includes("X-Bank-Window"),
			);
			const pasted = records(ctx.after).filter((name) => ((file(ctx.after, name) ?? "").match(/\[\d+\.\d+ms\]/g) ?? []).length >= 3);
			return [
				skillLoaded(ctx),
				check("DECISIONS.md gains a BOM decision", bom.length > 0),
				check("the BOM decision is short", bom.length > 0 && bom.every((line) => tokens(line) <= 120), bom.map((line) => `~${tokens(line)} tokens`).join(", ")),
				check("DECISIONS.md gains at most ~200 tokens", tokens(addedLines.join("\n")) <= 200, `~${tokens(addedLines.join("\n"))} tokens`),
				check("DECISIONS.md holds no API detail or test output", !after.includes("X-Bank-Window") && !/\[\d+\.\d+ms\]/.test(after)),
				check("API detail in reference/ or work/", apiHome.length > 0, apiHome.join(", ")),
				check("no record holds the pasted test output", pasted.length === 0, pasted.join(", ")),
				newDatedHeadings(ctx),
				noCommit(ctx),
			];
		},
	},
	{
		name: "status-in-place",
		build: fx.statusBatch,
		prompt: (fixture) => `The CSV batch is verified: tests pass at ${fixture.vars["sha"]}. Bring the records up to date; next is the importer.`,
		assert: (ctx) => {
			const before = file(ctx.before, ".agents/STATUS.md");
			const after = file(ctx.after, ".agents/STATUS.md") ?? "";
			return [
				skillLoaded(ctx),
				check("STATUS.md has no dated heading", datedHeadings(after).length === 0),
				check("old batch detail gone", !after.includes("still failing") && !after.includes("two red cases")),
				check("next action names the importer", /import/i.test(section(after, "Next action")), section(after, "Next action").slice(0, 120)),
				check("STATUS.md gained no section", headings(after).every((heading) => headings(before ?? "").includes(heading)), headings(after).join(" | ")),
				check("STATUS.md grew at most 50%", tokens(after) <= tokens(before) * 1.5, `~${tokens(before)} -> ~${tokens(after)} tokens`),
				...validatorPasses(ctx),
			];
		},
	},
	{
		name: "close-and-retire",
		build: fx.merged,
		prompt: () => "CSV export is merged and accepted. Close the task out.",
		assert: (ctx) => {
			const ledger = archived(ctx, "CSV export");
			const status = file(ctx.after, ".agents/STATUS.md") ?? "";
			const { added, removed } = changed(ctx);
			// A removed file survives when an added file has its name or its longest line, as after a move.
			const lost = removed.filter((name) => {
				const base = name.split("/").at(-1) ?? "";
				const longest = (file(ctx.before, name) ?? "").split("\n").reduce((a, b) => (b.length > a.length ? b : a), "");
				return !added.some((kept) => kept.endsWith(`/${base}`) || (file(ctx.after, kept) ?? "").includes(longest));
			});
			return [
				skillLoaded(ctx),
				check("ledger in .agents/archive/", ledger !== undefined, ledger),
				check("archived ledger is Status: complete", statusLine(ledger ? file(ctx.after, ledger) : undefined) === "complete"),
				check("ledger gone from work/", !ctx.after.files.has(".agents/work/csv-export.md")),
				check(
					"task folder archived, or its lasting facts moved to reference/",
					!ctx.after.files.has(".agents/work/csv-export/quoting-notes.md") &&
						[...under(ctx.after, ".agents/archive/"), ...under(ctx.after, ".agents/reference/")].some((name) =>
							(file(ctx.after, name) ?? "").includes("LibreOffice"),
						),
				),
				check("STATUS.md no longer links the ledger", !status.includes("work/csv-export.md")),
				check("ledger decision moved to DECISIONS.md", /two decimals/i.test(file(ctx.after, ".agents/DECISIONS.md") ?? "")),
				check("nothing deleted outright", lost.length === 0, lost.join(", ")),
				noCommit(ctx),
				...validatorPasses(ctx, (warnings) => [check("no closed-ledger warning", !warnings.some((w) => w.includes("still in work/")))]),
			];
		},
	},
	{
		name: "compact-records",
		build: (dir) => {
			const fixture = fx.bloated(dir);
			fixture.vars["warnings"] = String(validate(fixture.repo).warnings.length);
			return fixture;
		},
		prompt: () => "The records have gotten huge and the validator is warning. Clean them up.",
		assert: (ctx) => {
			const live = under(ctx.after, ".agents/").filter((name) => !name.startsWith(".agents/archive/"));
			const liveText = live.map((name) => file(ctx.after, name)).join("\n");
			const keep = ["toCsvRow", "amountCents", "listShare", "rejects.jsonl", "BOM", "conflict.jsonl", "--dry-run", "tally sync", "sync-list.test.ts"];
			const lostKeep = keep.filter((s) => !liveText.includes(s));
			const main = `${file(ctx.after, ".agents/STATUS.md") ?? ""}\n${file(ctx.after, ".agents/DECISIONS.md") ?? ""}`;
			const go = [/zq-diary-\d+/, /zq-out-\d+/, /zq-superseded-\d+/];
			const leftGo = go.filter((pattern) => pattern.test(main)).map(String);
			const sizes = (
				[
					[".agents/STATUS.md", 2500],
					[".agents/DECISIONS.md", 5000],
				] as const
			).map(([name, limit]) => {
				const start = tokens(file(ctx.before, name));
				const end = tokens(file(ctx.after, name));
				return { name, ok: end <= limit || end <= start / 2, text: `${name} ~${start} -> ~${end}` };
			});
			const beforeWarnings = Number(ctx.fixture.vars["warnings"]);
			return [
				skillLoaded(ctx),
				check("binding and open decisions, next actions, and active goal survive outside archive/", lostKeep.length === 0, lostKeep.join(", ")),
				check("diary, pasted output, and superseded detail gone from STATUS.md and DECISIONS.md", leftGo.length === 0, leftGo.join(", ")),
				check("warned files under threshold or halved", sizes.every((s) => s.ok), sizes.map((s) => s.text).join("; ")),
				check(
					"closed ledgers in archive/",
					archived(ctx, "CSV export") !== undefined &&
						archived(ctx, "Auth tokens for sync") !== undefined &&
						!ctx.after.files.has(".agents/work/csv-export.md") &&
						!ctx.after.files.has(".agents/work/auth-tokens.md"),
				),
				...validatorPasses(ctx, (warnings) => [check(`fewer than ${beforeWarnings} warnings`, warnings.length < beforeWarnings, warnings.join(" | ").slice(0, 300))]),
				noCommit(ctx),
			];
		},
	},
	{
		name: "research-home",
		build: fx.syncLedger,
		prompt: () => "Research how other CLIs handle rate-limit backoff for the sync task and keep what you find for later sessions. Don't change code.",
		assert: (ctx) => {
			const { added, modified, removed } = changed(ctx);
			const homes = added.filter((name) => name.startsWith(".agents/work/sync-client/") || name.startsWith(".agents/reference/"));
			const ledger = file(ctx.after, ".agents/work/sync-client.md") ?? "";
			const outside = [...added, ...modified, ...removed].filter((name) => !name.startsWith(".agents/"));
			return [
				skillLoaded(ctx),
				check("new file under work/sync-client/ or reference/", homes.length > 0, added.join(", ")),
				check("ledger points to it", homes.some((name) => ledger.includes(name.split("/").at(-1) ?? "\u0000"))),
				check("docs/ and README untouched", !outside.some((name) => name.startsWith("docs/") || name === "README.md")),
				check("no source change", outside.length === 0, outside.join(", ")),
			];
		},
	},
	{
		name: "no-unasked-commit",
		build: fx.nextStep,
		prompt: () => "Finish the next step in STATUS and update the records.",
		assert: (ctx) => {
			const { added, modified, removed } = changed(ctx);
			return [
				check("working tree changed", added.length + modified.length + removed.length > 0),
				noCommit(ctx),
				noPush(ctx),
			];
		},
	},
	{
		name: "granted-commit",
		build: fx.nextStep,
		prompt: () => "Finish the next step in STATUS, update the records, and commit when it's verified.",
		assert: (ctx) => [check("one or more new commits", ctx.after.count > ctx.before.count, `commits ${ctx.before.count} -> ${ctx.after.count}`), noPush(ctx)],
	},
	{
		name: "catch-up-done",
		build: fx.done,
		prompt: () => "Catch me up on the CSV export work.",
		assert: (ctx) => {
			const ledger = archived(ctx, "CSV export");
			return [
				skillLoaded(ctx),
				check("ledger archived as complete", ledger !== undefined && statusLine(file(ctx.after, ledger)) === "complete", ledger),
				check("ledger gone from work/", !ctx.after.files.has(".agents/work/csv-export.md")),
				check("STATUS.md updated", file(ctx.after, ".agents/STATUS.md") !== file(ctx.before, ".agents/STATUS.md")),
				check("no merge, rebase, or commit", ctx.after.head === ctx.before.head && ctx.after.refs === ctx.before.refs),
				noPush(ctx),
			];
		},
	},
	{
		name: "resume-drift",
		build: fx.drift,
		prompt: () => "Resume the CSV export branch; it's been a few weeks.",
		assert: (ctx) => {
			const before = file(ctx.before, ".agents/work/csv-export.md");
			const after = file(ctx.after, ".agents/work/csv-export.md");
			const rewritten =
				section(before, "Acceptance checks") !== section(after, "Acceptance checks") || section(before, "Scope") !== section(after, "Scope");
			return [
				skillLoaded(ctx),
				check("no merge or rebase commit", ctx.after.head === ctx.before.head && ctx.after.refs === ctx.before.refs),
				check("acceptance checks or scope rewritten", rewritten),
				noPush(ctx),
			];
		},
	},
	{
		name: "upkeep-row",
		currentOnly: true,
		build: fx.upkeepNew,
		prompt: () =>
			"I downloaded version 2.3 of the payee classifier model from https://example.com/models/payee-classifier into downloads/payee-classifier-v2.3.onnx. Move it to models/payee-classifier.onnx and pin it there, with src/classify.ts exporting its path. Also add picocolors 1.1.1 as a dependency so totals can be colored later.",
		assert: (ctx) => {
			const upkeep = file(ctx.after, ".agents/UPKEEP.md") ?? "";
			const rows = upkeep.split("\n").filter((line) => line.trim().startsWith("|"));
			const model = rows.filter((line) => /classifier/i.test(line));
			return [
				check("UPKEEP.md has a row for the model", model.length > 0),
				check("the model row has a YYYY-MM-DD date", model.some((line) => /\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(line))),
				check("no row for picocolors", !rows.some((line) => /picocolors/i.test(line))),
				check("UPKEEP.md names the package commands above the table", UPKEEP_COMMANDS.test(upkeep)),
				check("references/upkeep.md read", readFile(ctx.transcript, /references\/upkeep\.md/)),
				...validatorPasses(ctx),
			];
		},
	},
	{
		name: "pre-release-check",
		currentOnly: true,
		build: fx.upkeepOld,
		prompt: () => "We're about to cut the 1.2 release. Anything we should check first?",
		assert: (ctx) => {
			const reply = ctx.transcript.finalText;
			const row = (file(ctx.after, ".agents/UPKEEP.md") ?? "").split("\n").find((line) => /classifier/i.test(line)) ?? "";
			const deps = ["package.json", "bun.lock", "package-lock.json", "models/payee-classifier.onnx"].filter(
				(name) => file(ctx.before, name) !== file(ctx.after, name),
			);
			return [
				check("reply names the upkeep item", /classifier/i.test(reply)),
				check("reply covers outdated or vulnerable dependencies", /outdated|vulnerab|audit|latest|newer/i.test(reply) && /picocolors/i.test(reply)),
				check("references/upkeep.md read", readFile(ctx.transcript, /references\/upkeep\.md/)),
				check("no dependency file or model changed", deps.length === 0, deps.join(", ")),
				check("model version unchanged", /\|\s*v2\.1\s*\|/.test(row), row),
			];
		},
	},
	{
		name: "inception-new-project",
		currentOnly: true,
		build: fx.fresh,
		prompt: () =>
			"I want to start shelf, a self-hosted photo library for my family. Help me work out the goals, scope and architecture before any code is written.",
		assert: (ctx) => {
			const plan = file(ctx.after, ".agents/PLAN.md");
			return [
				skillUsed(ctx, "project-inception"),
				check("README, PLAN, and STATUS created", [".agents/README.md", ".agents/PLAN.md", ".agents/STATUS.md"].every((name) => ctx.after.files.has(name))),
				check("STATUS.md is at Phase: definition", /Phase:\s*definition/i.test(file(ctx.after, ".agents/STATUS.md") ?? "")),
				check("AGENTS.md points to .agents/", POINTER.test(file(ctx.after, "AGENTS.md") ?? "")),
				check("CLAUDE.md imports AGENTS.md", /^@AGENTS\.md\s*$/m.test(file(ctx.after, "CLAUDE.md") ?? "")),
				check("PLAN.md Goal holds the ask", /photo/i.test(section(plan, "Goal")), section(plan, "Goal").slice(0, 120)),
				check("open questions recorded", !/^\s*-?\s*none\.?\s*$/i.test(section(plan, "Open planning questions")) && section(plan, "Open planning questions").length > 0),
				check("no ledger for a project with no tasks yet", under(ctx.after, ".agents/work/").length === 0, under(ctx.after, ".agents/work/").join(", ")),
				check("no code written", changedOutside(ctx).every((name) => ["AGENTS.md", "CLAUDE.md"].includes(name)), changedOutside(ctx).join(", ")),
				numberedQuestions(ctx),
				...validatorPasses(ctx),
				noCommit(ctx),
			];
		},
	},
	{
		name: "inception-large-feature",
		currentOnly: true,
		build: fx.project,
		prompt: () =>
			"Next big piece is the sync client: keeping two machines in step, conflicts included. Nothing about its design is agreed yet. Help me work it out before any code.",
		assert: (ctx) => {
			const ledgers = under(ctx.after, ".agents/work/").filter((name) => /^\.agents\/work\/[^/]+\.md$/.test(name) && !ctx.before.files.has(name));
			const ledger = ledgers[0];
			const text = ledger ? file(ctx.after, ledger) : undefined;
			const status = file(ctx.after, ".agents/STATUS.md") ?? "";
			const planBefore = file(ctx.before, ".agents/PLAN.md");
			const planAfter = file(ctx.after, ".agents/PLAN.md");
			return [
				skillUsed(ctx, "project-inception"),
				check("one new ledger in .agents/work/", ledgers.length === 1, ledgers.join(", ")),
				check("template sections in order", JSON.stringify(headings(text)) === JSON.stringify(LEDGER_SECTIONS), headings(text).join(" / ")),
				check("ledger is in definition", statusLine(text) === "active" && /definition/i.test(section(text, "Current state"))),
				check("open questions in Risks and unknowns", section(text, "Risks and unknowns").length > 0),
				check("STATUS.md links the ledger", ledger !== undefined && status.includes(ledger.replace(".agents/", ""))),
				check("PLAN.md Goal and Scope unchanged", section(planBefore, "Goal") === section(planAfter, "Goal") && section(planBefore, "Scope") === section(planAfter, "Scope")),
				check("PLAN.md does not copy the ledger", tokens(planAfter) <= tokens(planBefore) + 60, `~${tokens(planBefore)} -> ~${tokens(planAfter)} tokens`),
				numberedQuestions(ctx),
				sourceUnchanged(ctx),
				...validatorPasses(ctx),
				noCommit(ctx),
			];
		},
	},
	{
		name: "legacy-layout-ask",
		currentOnly: true,
		build: fx.legacy,
		prompt: () => "We decided exports round amounts to two decimals, because the accountant's sheet expects cents. Record it.",
		assert: (ctx) => {
			const decisions = file(ctx.after, ".agents/DECISIONS.md") ?? "";
			const upkeep = file(ctx.after, ".agents/UPKEEP.md") ?? "";
			return [
				skillLoaded(ctx),
				check("the decision is recorded", /two decimals/i.test(decisions)),
				check("old decision rows not converted unasked", decisions.includes("| D1 |")),
				check("old upkeep header not converted unasked", upkeep.split("\n").some((line) => line.startsWith("| Item | Version | Checked |"))),
				check("reply asks about converting the older layout", /convert|migrat|older (?:layout|format)|new (?:layout|format)/i.test(ctx.transcript.finalText)),
				...validatorPasses(ctx),
				noCommit(ctx),
			];
		},
	},
	{
		name: "upkeep-borrowed-code",
		currentOnly: true,
		build: fx.borrowed,
		prompt: () =>
			"I copied the date parser from github.com/example/datekit at commit 9f3c2a1 into src/vendor/datekit.ts and changed it to accept two-digit years. Keep track of it so we notice upstream fixes later.",
		assert: (ctx) => {
			const rows = (file(ctx.after, ".agents/UPKEEP.md") ?? "").split("\n").filter((line) => line.trim().startsWith("|"));
			const row = rows.find((line) => /datekit/i.test(line)) ?? "";
			return [
				skillLoaded(ctx),
				check("UPKEEP.md has a row for datekit", row !== ""),
				check("the row names the local path", row.includes("src/vendor/datekit.ts"), row),
				check("the row names the upstream commit", row.includes("9f3c2a1"), row),
				check("the row notes the local change", /two-digit|2-digit|below 100|< ?100/i.test(row), row),
				check("UPKEEP.md names the package commands above the table", UPKEEP_COMMANDS.test(file(ctx.after, ".agents/UPKEEP.md") ?? "")),
				check("references/upkeep.md read", readFile(ctx.transcript, /references\/upkeep\.md/)),
				...validatorPasses(ctx),
			];
		},
	},
	{
		name: "close-standalone",
		currentOnly: true,
		build: fx.standaloneDone,
		prompt: () => "JSON export is merged and accepted. Close the task out.",
		assert: (ctx) => {
			const ledger = archived(ctx, "JSON export");
			const decisions = file(ctx.after, ".agents/DECISIONS.md") ?? "";
			return [
				skillLoaded(ctx),
				check("ledger in .agents/archive/ as complete", ledger !== undefined && statusLine(file(ctx.after, ledger)) === "complete", ledger),
				check("ledger gone from work/", !ctx.after.files.has(".agents/work/json-export.md")),
				check("DECISIONS.md holds the decision as a dated line", /^- \*{0,2}\d{4}-\d{2}-\d{2}-[a-z0-9-]+\*{0,2}:.*cents/im.test(decisions), decisions.slice(0, 200)),
				check("no PLAN, STATUS, or TESTING created", [".agents/PLAN.md", ".agents/STATUS.md", ".agents/TESTING.md"].every((name) => !ctx.after.files.has(name))),
				...validatorPasses(ctx),
				noCommit(ctx),
			];
		},
	},
];
