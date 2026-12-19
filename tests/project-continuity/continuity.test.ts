import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	LEDGER_PLACEHOLDERS,
	LEDGER_SECTIONS,
	LEDGER_TEMPLATE,
	POINTER_SECTION,
	PROJECT_RECORDS,
} from "../../skills/project-continuity/scripts/lib/records.ts";

const script = resolve("skills/project-continuity/scripts/continuity.ts");
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
	const root = mkdtempSync(join(tmpdir(), "continuity-test-"));
	roots.push(root);
	return root;
}

function write(root: string, name: string, text: string) {
	const file = join(root, name);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
}

function run(root: string, command: string | string[] = "validate", path = script) {
	const args = Array.isArray(command) ? command : [command];
	const result = Bun.spawnSync([process.execPath, path, args[0] ?? "", "--project-root", root, ...args.slice(1)]);
	return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const today = day(0);
const AGENTS = `# Existing repository rules\nKeep user notes.\n\n${POINTER_SECTION}`;
const README = PROJECT_RECORDS["README.md"]?.template ?? "";

function ledger(title: string, status: string, extra = "") {
	return `# ${title}

Status: ${status}
Owner: Morgan
Repository: app
Base: main
Project: none
Request source: Morgan, 2026-11-02

## Goal
${title} works.

## Acceptance checks
- [ ] It works.

## Scope
In: ${title}.
Out: nothing else.

## Current state
Phase: build
Next action: run the fixture.

## Decisions
| Decision | Reason | Evidence |
| --- | --- | --- |

## Findings
| Finding | Evidence | Status |
| --- | --- | --- |

## Changes
| Path or artifact | Change | Verification |
| --- | --- | --- |

## Risks and unknowns
- None.
${extra}`;
}

const singleStatus = `# Current work
## Project state
API migration underway.
## Current batch
Accept imported records.
## In progress
Verify import behavior.
## Next action

Run the import fixture.
## Blockers
None.
## Verification
Fixtures are recorded under tests/.
`;

const parallelStatus = `# Current work
## Project state
Database and API migration underway.
## Active tasks
- [Database](work/database.md): Morgan, active.
- [API](work/api.md#current-state): Alex, active.
- [Rollout](https://example.com/issues/3): awaiting integration.
## Next action

Prepare integration after both task acceptance checks pass.
## Blockers
Rollout depends on integration; database and API tasks may continue.
## Verification
Each task owns its evidence; project acceptance is pending.
`;

const decisions = (binding: string, superseded = "- None.\n") =>
	`## Binding decisions\n${binding}\n## Open decisions\n- None.\n\n## Superseded decisions\n${superseded}`;

/** Only AGENTS.md and the records README: the base every layout needs. */
function base(root: string) {
	write(root, "AGENTS.md", AGENTS);
	write(root, ".agents/README.md", README);
}

function project(root: string, status = singleStatus) {
	base(root);
	for (const [name, spec] of Object.entries(PROJECT_RECORDS)) {
		if (name === "STATUS.md" || name === "README.md") continue;
		write(root, `.agents/${name}`, spec.sections.map((heading) => `## ${heading}\nRecorded project context.\n`).join("\n"));
	}
	write(root, ".agents/DECISIONS.md", decisions("- 2026-11-02-whole-records: Keep records whole; partial copies drift.\n"));
	write(root, ".agents/STATUS.md", status);
}

function ledgers(root: string) {
	write(root, ".agents/work/database.md", ledger("Database", "active"));
	write(root, ".agents/work/api.md", ledger("API", "active"));
}

test("every template holds its required sections and its own scaffold text", () => {
	for (const [name, spec] of Object.entries(PROJECT_RECORDS)) {
		for (const section of spec.sections) expect(spec.template).toContain(`## ${section}\n`);
		for (const placeholder of spec.placeholders) expect(spec.template, `${name}: ${placeholder}`).toContain(placeholder);
	}
	for (const section of LEDGER_SECTIONS) expect(LEDGER_TEMPLATE).toContain(`## ${section}\n`);
	for (const placeholder of LEDGER_PLACEHOLDERS) expect(LEDGER_TEMPLATE).toContain(placeholder);
});

test("SKILL.md shows the same ledger template that init writes", () => {
	const skill = readFileSync(resolve("skills/project-continuity/SKILL.md"), "utf8");
	const shown = /## Task ledger template[\s\S]*?```markdown\n([\s\S]*?)```/.exec(skill)?.[1];
	expect(shown).toBe(LEDGER_TEMPLATE);
});

test("init writes only the README, the pointer, and CLAUDE.md unless asked for more", () => {
	const root = workspace();
	const result = run(root, "init");
	expect(result.code).toBe(0);
	expect(result.out).toContain("  .agents/README.md\n");
	expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain(POINTER_SECTION);
	expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
	for (const name of ["PLAN.md", "DECISIONS.md", "STATUS.md", "TESTING.md"]) expect(existsSync(join(root, ".agents", name))).toBe(false);
	expect(run(root).out).toContain("project continuity files are valid");
});

test("init writes the named records and a ledger, and the validator names every unfilled template line", () => {
	const root = workspace();
	const result = run(root, ["init", "plan", "DECISIONS", "status.md", "testing", "--ledger", "pdf-export"]);
	expect(result.code).toBe(0);
	for (const name of Object.keys(PROJECT_RECORDS)) expect(result.out).toContain(`.agents/${name}`);
	expect(result.out).toContain(".agents/work/pdf-export.md");
	const validation = run(root);
	expect(validation.code).toBe(2);
	for (const [name, spec] of Object.entries(PROJECT_RECORDS))
		for (const placeholder of spec.placeholders) expect(validation.out).toContain(`.agents/${name}: replace scaffold text '${placeholder}'`);
	for (const placeholder of LEDGER_PLACEHOLDERS) expect(validation.out).toContain(`.agents/work/pdf-export.md: replace template text '${placeholder}'`);
	expect(run(root, ["init", "roadmap"]).err).toContain("unknown record 'roadmap'");
	expect(run(root, ["init", "--ledger", "PDF Export"]).err).toContain("lowercase words joined by hyphens");
});

test("init appends the pointer to an AGENTS.md without one, and a mention of another .agents/ folder does not count", () => {
	const root = workspace();
	project(root, parallelStatus);
	ledgers(root);
	write(root, "AGENTS.md", "# Own rules\nProject skills live in `.agents/skills/`.");
	expect(run(root).out).toContain("AGENTS.md does not point to .agents/README.md");
	const before = readFileSync(join(root, ".agents/STATUS.md"), "utf8");
	const result = run(root, "init");
	expect(result.code).toBe(0);
	expect(result.out).toContain("created:\n  CLAUDE.md\n");
	expect(result.out).toContain("added the Project records section to AGENTS.md");
	expect(readFileSync(join(root, ".agents/STATUS.md"), "utf8")).toBe(before);
	expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(`# Own rules\nProject skills live in \`.agents/skills/\`.\n\n${POINTER_SECTION}`);
	expect(run(root).code).toBe(0);
	expect(run(root, "init").out).not.toContain("added the Project records section");
});

test("a CLAUDE.md without the AGENTS.md import gets a notice from init and a warning from validate", () => {
	const root = workspace();
	base(root);
	write(root, "CLAUDE.md", "# Own rules\n");
	const result = run(root, "init");
	expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("# Own rules\n");
	expect(result.out).toContain("NOTICE: add a line containing @AGENTS.md");
	expect(run(root).out).toContain("WARNING: CLAUDE.md does not import AGENTS.md");
	write(root, "CLAUDE.md", "# Own rules\n@AGENTS.md\n");
	expect(run(root, "init").out).not.toContain("@AGENTS.md");
	expect(run(root).out).toContain("project continuity files are valid");
});

test("records git ignores get a warning", () => {
	const root = workspace();
	base(root);
	if (Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode !== 0) return;
	write(root, ".gitignore", ".agents/\n");
	expect(run(root).out).toContain("WARNING: git ignores .agents/README.md");
	expect(run(root, "init").out).toContain("NOTICE: git ignores .agents/");
	write(root, ".gitignore", "node_modules/\n");
	expect(run(root).out).not.toContain("git ignores");
});

test("an installed copy without the collection's lib/ still runs", () => {
	const install = workspace();
	const installed = join(install, "project-continuity/scripts/continuity.ts");
	mkdirSync(join(dirname(installed), "lib"), { recursive: true });
	copyFileSync(script, installed);
	copyFileSync(resolve("skills/project-continuity/scripts/lib/records.ts"), join(dirname(installed), "lib/records.ts"));
	const root = workspace();
	expect(run(root, ["init", "plan"], installed).code).toBe(0);
	expect(run(root, "validate", installed).code).toBe(2);
	project(root);
	expect(run(root, "validate", installed).code).toBe(0);
});

test("any record needs the AGENTS.md pointer and the records README", () => {
	const root = workspace();
	expect(run(root).code).toBe(0);
	write(root, ".agents/work/import.md", ledger("Import", "active"));
	const bare = run(root).out;
	expect(bare).toContain("missing repository-root AGENTS.md");
	expect(bare).toContain("missing .agents/README.md");
	write(root, "AGENTS.md", "# Rules\nSkills live in ~/.agents/skills and `.agents/work/`.\n");
	expect(run(root).out).toContain("AGENTS.md does not point to .agents/README.md");
	write(root, "AGENTS.md", "# Rules\nRead `.agents/README.md` first.\n");
	write(root, ".agents/README.md", README);
	expect(run(root).code).toBe(0);
});

test("each project record is checked once it exists, and none is required before it is needed", () => {
	const root = workspace();
	base(root);
	write(root, ".agents/work/import.md", ledger("Import", "complete"));
	write(root, ".agents/DECISIONS.md", decisions("- 2026-11-02-whole-records: Keep records whole.\n"));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).not.toContain("missing");
	write(root, ".agents/TESTING.md", "## Evidence standard\nTests pass.\n");
	const partial = run(root);
	expect(partial.code).toBe(2);
	expect(partial.out).toContain(".agents/TESTING.md: missing section '## Fast checks'");
	expect(partial.out).not.toContain("PLAN.md");
	expect(partial.out).not.toContain("STATUS.md");
});

test("compactness warns by tokens, so a few long lines still count", () => {
	const root = workspace();
	project(root);
	const decision = `- 2026-11-02-whole-records-NN: ${"The importer keeps each source record whole and records its checksum. ".repeat(30)}\n`;
	write(root, ".agents/DECISIONS.md", decisions(Array.from({ length: 20 }, (_, n) => decision.replace("NN", String(n))).join("")));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toMatch(/DECISIONS\.md: ~[\d,]+ tokens exceeds the 5,000-token review threshold/);
});

test("single-task status remains valid and requires a nonempty next action", () => {
	const root = workspace();
	project(root);
	expect(run(root).out).toContain("project continuity files are valid");
	write(root, ".agents/STATUS.md", singleStatus.replace("Run the import fixture.", ""));
	const result = run(root);
	expect(result.code).toBe(2);
	expect(result.out).toContain("Next action");
});

test("status needs either single-task sections or an active-task view", () => {
	const root = workspace();
	project(root, singleStatus.replace(/## Current batch[\s\S]*?## Next action/, "## Next action"));
	expect(run(root).code).toBe(2);
	project(root, parallelStatus.replace(/## Active tasks[\s\S]*?## Next action/, "## Active tasks\n\n## Next action"));
	expect(run(root).code).toBe(2);
});

test("a section heading inside a code fence does not count", () => {
	const root = workspace();
	project(root);
	write(root, ".agents/TESTING.md", "## Evidence standard\nx\n## Fast checks\nx\n## Full checks\nx\n## Environment\nx\n```text\n## Known gaps\n```\n");
	expect(run(root).out).toContain(".agents/TESTING.md: missing section '## Known gaps'");
});

test("every open ledger must be linked from Active tasks", () => {
	const root = workspace();
	project(root, parallelStatus);
	ledgers(root);
	write(root, ".agents/work/historical.md", ledger("Historical", "blocked"));
	const unlinked = run(root);
	expect(unlinked.code).toBe(2);
	expect(unlinked.out).toContain("Active tasks does not link the blocked ledger work/historical.md");
	expect(unlinked.out).not.toContain("work/api.md");
	write(root, ".agents/work/historical.md", ledger("Historical", "complete"));
	expect(run(root).code).toBe(0);
	project(root);
	const batch = run(root);
	expect(batch.code).toBe(2);
	expect(batch.out).toContain("2 open ledgers in work/; replace Current batch and In progress with '## Active tasks'");
});

test("local links in records must resolve, in any form", () => {
	const root = workspace();
	project(root, parallelStatus);
	ledgers(root);
	write(root, ".agents/work/API notes.md", ledger("API notes", "complete"));
	const original = "[API](work/api.md#current-state)";
	for (const link of ['[API](work/api.md "API task")', "[API](<work/api.md>)", "[API](./work/api.md)", "[API](work/api.md) and [notes](work/API%20notes.md)"]) {
		write(root, ".agents/STATUS.md", parallelStatus.replace(original, link));
		expect(run(root).code).toBe(0);
	}
	rmSync(join(root, ".agents/work/api.md"));
	write(root, ".agents/STATUS.md", parallelStatus);
	const missing = run(root);
	expect(missing.code).toBe(2);
	expect(missing.out).toContain(".agents/STATUS.md:6: local link does not resolve: work/api.md#current-state");
	expect(missing.out).not.toContain("example.com");
	write(root, ".agents/PLAN.md", `${readFileSync(join(root, ".agents/PLAN.md"), "utf8")}\n1. Import. [ledger](work/import.md)\n\`\`\`text\n[code](work/none.md)\n\`\`\`\n`);
	write(root, ".agents/work/database.md", ledger("Database", "active", "Evidence: [run](database/run.txt), [PR](https://example.com/pr/1)\n"));
	const out = run(root).out;
	expect(out).toContain(".agents/PLAN.md:");
	expect(out).toContain("local link does not resolve: work/import.md");
	expect(out).toMatch(/\.agents\/work\/database\.md:\d+: local link does not resolve: database\/run\.txt/);
	expect(out).not.toContain("none.md");
});

test("validator output stops at whole lines within its token budget unless --all", () => {
	const root = workspace();
	project(root, parallelStatus);
	ledgers(root);
	const links = Array.from({ length: 300 }, (_, index) => `[gone](work/gone-${index}.md)`).join("\n");
	write(root, ".agents/PLAN.md", `${readFileSync(join(root, ".agents/PLAN.md"), "utf8")}\n${links}\n`);
	const bounded = run(root);
	expect(bounded.code).toBe(2);
	const lines = bounded.out.trim().split("\n");
	expect(lines.at(-1)).toMatch(/^TRUNCATED: \d+ more errors and 0 more warnings; rerun with --all/);
	expect(lines.slice(0, -1).every((line) => /^ERROR: .*gone-\d+\.md$/.test(line))).toBe(true);
	const all = run(root, ["validate", "--all"]);
	expect(all.code).toBe(2);
	expect(all.out).not.toContain("TRUNCATED");
	expect(all.out.match(/gone-\d+\.md/g)?.length).toBe(300);
});

test("an Active tasks entry longer than one line warns", () => {
	const root = workspace();
	ledgers(root);
	project(root, parallelStatus.replace("Alex, active.", "Alex, active.\n  Next: verify the endpoint, then rerun the contract tests."));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toContain("WARNING: .agents/STATUS.md: 1 Active tasks entry is longer than one line (line 6)");
	project(root, parallelStatus.replace("Alex, active.", `Alex, active. ${"The endpoint returns paged results and still needs contract tests. ".repeat(4)}`));
	expect(run(root).out).toContain("1 Active tasks entry is longer than one line");
	project(root, parallelStatus);
	expect(run(root).out).not.toContain("WARNING");
});

test("decisions are one line each with a real date and a unique slug; superseded ones belong below", () => {
	const root = workspace();
	project(root);
	expect(run(root).out).not.toContain("WARNING");
	write(root, ".agents/DECISIONS.md", decisions("- None yet.\n"));
	expect(run(root).out).not.toContain("WARNING");
	write(root, ".agents/DECISIONS.md", decisions("| ID | Decision | Reason |\n| --- | --- | --- |\n| D1 | Keep records whole | |\n"));
	expect(run(root).out).toContain(
		"WARNING: .agents/DECISIONS.md: 1 decision not written as '- YYYY-MM-DD-slug: ...' with a real date (line 4); if this is an older layout, ask the user before converting it",
	);
	write(
		root,
		".agents/DECISIONS.md",
		decisions(
			"- **2026-11-02-whole-records**: Keep records whole; superseded lines stay.\n- D3: Old format. Superseded by 2026-12-01-new-format.\n- 2026-99-99-bad-date: Not a date.\n- 2026-11-03-dup: First.\n- 2026-11-04-wrapped: Starts here\n  and goes on.\n",
			"- 2026-10-01-copies: Copy records per task (rejected: drift).\n- 2026-11-03-dup: Again.\n",
		),
	);
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toContain("1 row under Binding decisions marked superseded (line 3)");
	expect(result.out).toContain("2 decisions not written as '- YYYY-MM-DD-slug: ...' with a real date (line 3, 4)");
	expect(result.out).toContain("1 decision spans more than one line (line 6)");
	expect(result.out).toContain("decision ID 2026-11-03-dup is used more than once (line 5, 14)");
});

const UPKEEP_LINE = "Also review each pinned package that `npm outdated` reports, and what `npm audit` flags.\n\n";
const upkeep = (rows: string, intro = UPKEEP_LINE) => `# Upkeep

${intro}| Item | Path | Version | Checked | Check for new | Note |
| --- | --- | --- | --- | --- | --- |
| parser | \`src/vendor/\`, src/parse.ts | abc1234 | ${today} | github.com/x/parser | behind: def5678; local patch for CRLF |
| bank API | | sunset ${day(400)} | ${today} | bank changelog | |
${rows}`;

test("upkeep rows: required cells, real dates, existing paths, and age", () => {
	const root = workspace();
	project(root);
	write(root, "src/vendor/a.ts", "");
	write(root, "src/parse.ts", "");
	write(root, ".agents/UPKEEP.md", upkeep(""));
	expect(run(root).out).toContain("project continuity files are valid");
	for (const [row, message] of [
		["| x | | 1.0 | 2026-02-30 | npm | |", "not a YYYY-MM-DD date"],
		["| x | | 1.0 | 17/12/2026 | npm | |", "not a YYYY-MM-DD date"],
		[`| x | | | ${today} | npm | |`, "'Version' is empty"],
		[`| x | | 1.0 | ${today} |`, "expected 6"],
		[`| x | vendor/gone.ts | 1.0 | ${today} | npm | |`, "Path 'vendor/gone.ts' does not exist"],
	] as const) {
		write(root, ".agents/UPKEEP.md", upkeep(`${row}\n`));
		const result = run(root);
		expect(result.code).toBe(2);
		expect(result.out).toContain(message);
		expect(result.out).toContain("UPKEEP.md:9");
	}
	write(root, ".agents/UPKEEP.md", upkeep("| x | | 1.0 | 2020-01-01 | npm | |\n"));
	const stale = run(root);
	expect(stale.code).toBe(0);
	expect(stale.out).toMatch(/WARNING: \.agents\/UPKEEP\.md:9: Checked 2020-01-01 is \d+ days old/);
	write(root, ".agents/UPKEEP.md", upkeep("").replace("| Note |", "| Notes |"));
	expect(run(root).out).toContain("missing table header");
});

test("upkeep warns on a date in Version that has passed or is near", () => {
	const root = workspace();
	project(root);
	write(root, "src/vendor/a.ts", "");
	write(root, "src/parse.ts", "");
	write(root, ".agents/UPKEEP.md", upkeep(`| cert | | expires ${day(-3)} | ${today} | ops | |\n| token | | ${day(20)} | ${today} | ops | |\n`));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toContain(`UPKEEP.md:9: the date ${day(-3)} in Version has passed`);
	expect(result.out).toContain(`UPKEEP.md:10: the date ${day(20)} in Version is 20 days away`);
});

test("upkeep rows after a gap are an error, and the table needs the package commands above it", () => {
	const root = workspace();
	project(root);
	write(root, "src/vendor/a.ts", "");
	write(root, "src/parse.ts", "");
	write(root, ".agents/UPKEEP.md", upkeep("\n| hidden | gone/ | | not-a-date | |  |\n"));
	const gap = run(root);
	expect(gap.code).toBe(2);
	expect(gap.out).toContain("UPKEEP.md:10: table row after the table ended");
	const missing = "no line above the table names the package manager's outdated and audit commands";
	write(root, ".agents/UPKEEP.md", upkeep("", ""));
	expect(run(root).out).toContain(missing);
	write(root, ".agents/UPKEEP.md", upkeep("", "# Upkeep\n\nItems no package tool or CI reports.\n\n"));
	expect(run(root).out).toContain(missing);
});

test("the older upkeep layout still validates and asks before converting", () => {
	const root = workspace();
	base(root);
	write(root, ".agents/UPKEEP.md", `${UPKEEP_LINE}| Item | Version | Checked | Check for new | Note |\n| --- | --- | --- | --- | --- |\n| model | v2 | ${today} | example.com | |\n| x | 1.0 | 17/12/2026 | npm | |\n`);
	const result = run(root);
	expect(result.code).toBe(2);
	expect(result.out).toContain("older table layout without a Path column; ask the user before converting it");
	expect(result.out).toContain("UPKEEP.md:6: Checked '17/12/2026' is not a YYYY-MM-DD date");
});

test("ledgers or upkeep without project records are checked alone", () => {
	const root = workspace();
	base(root);
	write(root, ".agents/work/import.md", ledger("Import", "active"));
	write(root, ".agents/UPKEEP.md", upkeep("").replace(/\| parser .*\n/, ""));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).not.toContain("missing");
	expect(existsSync(join(root, ".agents/PLAN.md"))).toBe(false);
	write(root, ".agents/work/import.md", ledger("Import", "active").replace("Status: active\n", ""));
	const missing = run(root);
	expect(missing.code).toBe(2);
	expect(missing.out).toContain(".agents/work/import.md: missing 'Status:' line");
	expect(missing.out).not.toContain("STATUS.md");
});

test("a ledger keeps the template's sections in order and no template text", () => {
	const root = workspace();
	base(root);
	write(root, ".agents/work/import.md", ledger("Import", "active").replace("## Findings\n| Finding | Evidence | Status |\n| --- | --- | --- |\n\n", ""));
	expect(run(root).out).toContain(".agents/work/import.md: missing '## Findings'; ledgers keep the template's sections");
	write(root, ".agents/work/import.md", ledger("Import", "active").replace("## Goal\nImport works.\n\n", "").replace("## Risks and unknowns", "## Goal\nImport works.\n\n## Risks and unknowns"));
	expect(run(root).out).toContain(".agents/work/import.md: sections out of the template's order");
	write(root, ".agents/work/import.md", ledger("Import", "active").replace("Next action: run the fixture.", "Next action: <one concrete next action>"));
	expect(run(root).out).toContain("replace template text '<one concrete next action>'");
	write(root, ".agents/work/import.md", ledger("Import", "active", "```text\nStatus: done\n```\n"));
	expect(run(root).code).toBe(0);
});

test("every top-level ledger needs an exact status value", () => {
	const root = workspace();
	project(root);
	write(root, ".agents/work/notes/research.md", "No status needed in a task folder.\n");
	for (const status of ["complete", "dropped"]) {
		write(root, ".agents/work/import.md", ledger("Import", status));
		expect(run(root).code).toBe(0);
	}
	for (const status of ["done", "active (audit finished)", "Active", ""]) {
		write(root, ".agents/work/import.md", ledger("Import", status));
		const result = run(root);
		expect(result.code).toBe(2);
		expect(result.out).toContain(`.agents/work/import.md: Status '${status}' is not exactly one of`);
	}
	expect(run(root).out).not.toContain("research.md");
});

test("a closed ledger still in work/ warns to retire it", () => {
	const root = workspace();
	project(root);
	write(root, ".agents/work/import.md", ledger("Import", "complete"));
	write(root, ".agents/work/export.md", ledger("Export", "dropped"));
	write(root, ".agents/archive/old.md", "# Old\nStatus: complete\n[gone](missing.md)\n");
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toContain("WARNING: .agents/work/import.md: Status is complete but the ledger is still in work/; retire it to .agents/archive/");
	expect(result.out).toContain("WARNING: .agents/work/export.md: Status is dropped");
	expect(result.out).not.toContain("old.md");
});

test("a ledger over 4,000 estimated tokens warns", () => {
	const root = workspace();
	project(root);
	const finding = "- The importer keeps each source record whole and records its checksum.\n";
	write(root, ".agents/work/import.md", ledger("Import", "complete", finding.repeat(120)));
	expect(run(root).out).not.toContain("token");
	write(root, ".agents/work/import.md", ledger("Import", "complete", finding.repeat(400)));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toMatch(/WARNING: \.agents\/work\/import\.md: ~[\d,]+ tokens exceeds the 4,000-token review threshold/);
});

test("two or more dated headings in status or a ledger warn", () => {
	const root = workspace();
	project(root, `${singleStatus}\n## Update 2026-11-02\nShipped.\n`);
	write(root, ".agents/work/import.md", ledger("Import", "complete", "\n### Session 2026-11-01\nDid a thing.\n"));
	expect(run(root).out).not.toContain("headings carry a date");
	project(root, `${singleStatus}\n## Update 2026-11-02\nShipped.\n### Release v1 (2026-11-03)\nShipped.\n\n\`\`\`text\n# 2026-11-04 not a heading\n\`\`\`\n`);
	write(root, ".agents/work/import.md", ledger("Import 2026-10-30", "complete", "\n### Session 2026-11-01\nDid a thing.\n"));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toContain("WARNING: .agents/STATUS.md: 2 headings carry a date");
	expect(result.out).toContain("WARNING: .agents/work/import.md: 2 headings carry a date (first at line 1)");
	expect(result.out).toContain("records hold current state");
});

test('"Not decided" outside the open-question sections warns that the plan is unfinished', () => {
	const root = workspace();
	project(root);
	write(root, ".agents/PLAN.md", `${readFileSync(join(root, ".agents/PLAN.md"), "utf8").replace("## Scope\nRecorded project context.", "## Scope\nNot decided; see Open planning questions.")}\n`);
	write(root, ".agents/work/import.md", ledger("Import", "active").replace("- None.", "- Not decided: rollout order."));
	write(root, ".agents/STATUS.md", singleStatus.replace("## Current batch", "## Active tasks\n- [Import](work/import.md): Morgan, active.\n## Current batch"));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toMatch(/WARNING: \.agents\/PLAN\.md: 1 line outside the open-question sections says "Not decided" \(line \d+\)/);
	expect(result.out).not.toContain("import.md");
});
