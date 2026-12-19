import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { POINTER_SECTION, PROJECT_RECORDS } from "../../skills/project-continuity/scripts/lib/records.ts";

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

function run(root: string, command = "validate", path = script) {
	const result = Bun.spawnSync([process.execPath, path, command, "--project-root", root]);
	return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

const today = new Date().toISOString().slice(0, 10);
const AGENTS = `# Existing repository rules\nKeep user notes.\n\n${POINTER_SECTION}`;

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

function project(root: string, status = singleStatus) {
	write(root, "AGENTS.md", AGENTS);
	for (const [name, spec] of Object.entries(PROJECT_RECORDS)) {
		if (name === "STATUS.md") continue;
		write(root, `.agents/${name}`, spec.sections.map((heading) => `## ${heading}\nRecorded project context.\n`).join("\n"));
	}
	write(root, ".agents/DECISIONS.md", decisions("- 2026-11-02-whole-records: Keep records whole; partial copies drift.\n"));
	write(root, ".agents/STATUS.md", status);
}

function ledgers(root: string) {
	write(root, ".agents/work/database.md", "# Database\nStatus: active\nNext action: run the migration fixture.\n");
	write(root, ".agents/work/api.md", "# API\nStatus: active\nNext action: verify the endpoint.\n");
}

test("every template holds its required sections and its own scaffold text", () => {
	for (const [name, spec] of Object.entries(PROJECT_RECORDS)) {
		for (const section of spec.sections) expect(spec.template).toContain(`## ${section}\n`);
		for (const placeholder of spec.placeholders) expect(spec.template, `${name}: ${placeholder}`).toContain(placeholder);
	}
});

test("init writes the records, the pointer, and CLAUDE.md, and the validator names every unfilled template line", () => {
	const root = workspace();
	const result = run(root, "init");
	expect(result.code).toBe(0);
	for (const name of Object.keys(PROJECT_RECORDS)) expect(result.out).toContain(`.agents/${name}`);
	expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain(POINTER_SECTION);
	expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
	const validation = run(root);
	expect(validation.code).toBe(2);
	for (const [name, spec] of Object.entries(PROJECT_RECORDS))
		for (const placeholder of spec.placeholders) expect(validation.out).toContain(`.agents/${name}: replace scaffold text '${placeholder}'`);
});

test("init keeps existing records and appends the pointer to an AGENTS.md without one", () => {
	const root = workspace();
	project(root, parallelStatus);
	ledgers(root);
	write(root, "AGENTS.md", "# Own rules\nKeep user notes.");
	const before = readFileSync(join(root, ".agents/STATUS.md"), "utf8");
	const result = run(root, "init");
	expect(result.code).toBe(0);
	expect(result.out).toContain("created:\n  CLAUDE.md\n");
	expect(result.out).not.toContain(".agents/");
	expect(result.out).toContain("added the Project records section to AGENTS.md");
	expect(readFileSync(join(root, ".agents/STATUS.md"), "utf8")).toBe(before);
	expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(`# Own rules\nKeep user notes.\n\n${POINTER_SECTION}`);
	expect(run(root).code).toBe(0);
	expect(run(root, "init").out).not.toContain("added the Project records section");
});

test("init keeps an existing CLAUDE.md and asks for the AGENTS.md import", () => {
	const root = workspace();
	write(root, "CLAUDE.md", "# Own rules\n");
	const result = run(root, "init");
	expect(result.code).toBe(0);
	expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("# Own rules\n");
	expect(result.out).toContain("NOTICE: add a line containing @AGENTS.md");
	write(root, "CLAUDE.md", "# Own rules\n@AGENTS.md\n");
	expect(run(root, "init").out).not.toContain("@AGENTS.md");
});

test("an installed copy without the collection's lib/ still runs", () => {
	const install = workspace();
	const installed = join(install, "project-continuity/scripts/continuity.ts");
	mkdirSync(join(dirname(installed), "lib"), { recursive: true });
	copyFileSync(script, installed);
	copyFileSync(resolve("skills/project-continuity/scripts/lib/records.ts"), join(dirname(installed), "lib/records.ts"));
	const root = workspace();
	expect(run(root, "init", installed).code).toBe(0);
	expect(run(root, "validate", installed).code).toBe(2);
	project(root);
	expect(run(root, "validate", installed).code).toBe(0);
});

test("any record needs a root AGENTS.md that points to .agents/", () => {
	const root = workspace();
	expect(run(root).code).toBe(0);
	write(root, ".agents/work/import.md", "# Import\nStatus: active\n");
	expect(run(root).out).toContain("missing repository-root AGENTS.md");
	write(root, "AGENTS.md", "# Rules\nSkills live in ~/.agents/skills.\n");
	expect(run(root).out).toContain("AGENTS.md does not point to .agents/");
	write(root, "AGENTS.md", "# Rules\nRead `.agents/README.md` first.\n");
	expect(run(root).code).toBe(0);
});

test("compactness warns by tokens, so a few long lines still count", () => {
	const root = workspace();
	project(root);
	const decision = `- 2026-11-02-whole-records: ${"The importer keeps each source record whole and records its checksum. ".repeat(30)}\n`;
	write(root, ".agents/DECISIONS.md", decisions(decision.repeat(20)));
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
	write(root, ".agents/work/historical.md", "# Historical\nStatus: blocked\n");
	const unlinked = run(root);
	expect(unlinked.code).toBe(2);
	expect(unlinked.out).toContain("Active tasks does not link the blocked ledger work/historical.md");
	expect(unlinked.out).not.toContain("work/api.md");
	write(root, ".agents/work/historical.md", "# Historical\nStatus: complete\n");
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
	write(root, ".agents/work/API notes.md", "# API notes\nStatus: complete\n");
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
	write(root, ".agents/work/database.md", "# Database\nStatus: active\nEvidence: [run](database/run.txt), [PR](https://example.com/pr/1)\n");
	const out = run(root).out;
	expect(out).toContain(".agents/PLAN.md:");
	expect(out).toContain("local link does not resolve: work/import.md");
	expect(out).toContain(".agents/work/database.md:3: local link does not resolve: database/run.txt");
	expect(out).not.toContain("none.md");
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

test("binding decisions need a date and slug ID; superseded ones belong below", () => {
	const root = workspace();
	project(root);
	expect(run(root).out).not.toContain("WARNING");
	write(root, ".agents/DECISIONS.md", decisions("- None yet.\n"));
	expect(run(root).out).not.toContain("WARNING");
	write(root, ".agents/DECISIONS.md", decisions("| ID | Decision | Reason |\n| --- | --- | --- |\n| D1 | Keep records whole | |\n"));
	expect(run(root).out).toContain(
		"WARNING: .agents/DECISIONS.md: 1 binding decision not written as '- YYYY-MM-DD-slug: ...' (line 4); if this is an older layout, ask the user before converting it",
	);
	write(root, ".agents/DECISIONS.md", decisions("- **2026-11-02-whole-records**: Keep records whole.\n- D3: Old format. Superseded by 2026-12-01-new-format.\n", "- 2026-10-01-copies: Copy records per task (rejected: drift).\n"));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toContain("1 row under Binding decisions marked superseded (line 3)");
	expect(result.out).toContain("1 binding decision not written as '- YYYY-MM-DD-slug: ...' (line 3)");
});

const upkeep = (rows: string) => `# Upkeep

| Item | Path | Version | Checked | Check for new | Note |
| --- | --- | --- | --- | --- | --- |
| parser | \`src/vendor/\`, src/parse.ts | abc1234 | ${today} | github.com/x/parser | behind: def5678; local patch for CRLF |
| bank API | | sunset 2027-06-01 | ${today} | bank changelog | |
${rows}`;

test("upkeep rows: required cells, real dates, existing paths, and age", () => {
	const root = workspace();
	project(root);
	write(root, "src/vendor/a.ts", "");
	write(root, "src/parse.ts", "");
	expect(run(root).code).toBe(0);
	write(root, ".agents/UPKEEP.md", upkeep(""));
	expect(run(root).out).toContain("project continuity files are valid");
	for (const [row, message] of [
		[`| x | | 1.0 | 2026-02-30 | npm | |`, "not a YYYY-MM-DD date"],
		[`| x | | 1.0 | 17/12/2026 | npm | |`, "not a YYYY-MM-DD date"],
		[`| x | | | ${today} | npm | |`, "'Version' is empty"],
		[`| x | | 1.0 | ${today} |`, "expected 6"],
		[`| x | vendor/gone.ts | 1.0 | ${today} | npm | |`, "Path 'vendor/gone.ts' does not exist"],
	] as const) {
		write(root, ".agents/UPKEEP.md", upkeep(`${row}\n`));
		const result = run(root);
		expect(result.code).toBe(2);
		expect(result.out).toContain(message);
		expect(result.out).toContain("UPKEEP.md:7");
	}
	write(root, ".agents/UPKEEP.md", upkeep("| x | | 1.0 | 2020-01-01 | npm | |\n"));
	const stale = run(root);
	expect(stale.code).toBe(0);
	expect(stale.out).toMatch(/WARNING: \.agents\/UPKEEP\.md:7: Checked 2020-01-01 is \d+ days old/);
	write(root, ".agents/UPKEEP.md", upkeep("").replace("| Note |", "| Notes |"));
	expect(run(root).out).toContain("missing table header");
});

test("the older upkeep layout still validates and asks before converting", () => {
	const root = workspace();
	write(root, "AGENTS.md", AGENTS);
	write(root, ".agents/UPKEEP.md", `| Item | Version | Checked | Check for new | Note |\n| --- | --- | --- | --- | --- |\n| model | v2 | ${today} | example.com | |\n| x | 1.0 | 17/12/2026 | npm | |\n`);
	const result = run(root);
	expect(result.code).toBe(2);
	expect(result.out).toContain("older table layout without a Path column; ask the user before converting it");
	expect(result.out).toContain("UPKEEP.md:4: Checked '17/12/2026' is not a YYYY-MM-DD date");
});

test("ledgers or upkeep without project records are checked alone and not bootstrapped", () => {
	const root = workspace();
	write(root, "AGENTS.md", AGENTS);
	write(root, ".agents/work/import.md", "# Import\nStatus: active\nNext action: inspect the fixture.\n");
	write(root, ".agents/UPKEEP.md", upkeep("").replace(/\| parser .*\n/, ""));
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).not.toContain("missing");
	expect(existsSync(join(root, ".agents/PLAN.md"))).toBe(false);
	write(root, ".agents/work/import.md", "# Import\nNext action: inspect the fixture.\n");
	const missing = run(root);
	expect(missing.code).toBe(2);
	expect(missing.out).toContain(".agents/work/import.md: missing 'Status:' line");
	expect(missing.out).not.toContain("STATUS.md");
});

test("a full layout still reports missing records beside its ledgers", () => {
	const root = workspace();
	project(root);
	write(root, ".agents/work/import.md", "# Import\nStatus: complete\n");
	rmSync(join(root, ".agents/TESTING.md"));
	const result = run(root);
	expect(result.code).toBe(2);
	expect(result.out).toContain("missing .agents/TESTING.md");
	expect(result.out).not.toContain("ERROR: .agents/work/import.md");
});

test("every top-level ledger needs an exact status value", () => {
	const root = workspace();
	project(root);
	write(root, ".agents/work/notes/research.md", "No status needed in a task folder.\n");
	for (const status of ["complete", "dropped"]) {
		write(root, ".agents/work/import.md", `# Import\nStatus: ${status}\n`);
		expect(run(root).code).toBe(0);
	}
	for (const status of ["done", "active (audit finished)", "Active", "active | blocked | complete | dropped", ""]) {
		write(root, ".agents/work/import.md", `# Import\nStatus: ${status}\n`);
		const result = run(root);
		expect(result.code).toBe(2);
		expect(result.out).toContain(`.agents/work/import.md: Status '${status}' is not exactly one of`);
	}
	expect(run(root).out).not.toContain("research.md");
});

test("a closed ledger still in work/ warns to retire it", () => {
	const root = workspace();
	project(root);
	write(root, ".agents/work/import.md", "# Import\nStatus: complete\n");
	write(root, ".agents/work/export.md", "# Export\nStatus: dropped\n");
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
	write(root, ".agents/work/import.md", `# Import\nStatus: complete\n\n## Findings\n${finding.repeat(150)}`);
	expect(run(root).out).not.toContain("token");
	write(root, ".agents/work/import.md", `# Import\nStatus: complete\n\n## Findings\n${finding.repeat(400)}`);
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toMatch(/WARNING: \.agents\/work\/import\.md: ~[\d,]+ tokens exceeds the 4,000-token review threshold/);
});

test("two or more dated headings in status or a ledger warn", () => {
	const root = workspace();
	project(root, `${singleStatus}\n## Update 2026-11-02\nShipped.\n`);
	write(root, ".agents/work/import.md", "# Import\nStatus: complete\n\n## Session 2026-11-01\nDid a thing.\n");
	expect(run(root).out).not.toContain("headings carry a date");
	project(root, `${singleStatus}\n## Update 2026-11-02\nShipped.\n### Release v1 (2026-11-03)\nShipped.\n\n\`\`\`text\n# 2026-11-04 not a heading\n\`\`\`\n`);
	write(root, ".agents/work/import.md", "# Import 2026-10-30\nStatus: complete\n\n## Session 2026-11-01\nDid a thing.\n");
	const result = run(root);
	expect(result.code).toBe(0);
	expect(result.out).toContain("WARNING: .agents/STATUS.md: 2 headings carry a date");
	expect(result.out).toContain("WARNING: .agents/work/import.md: 2 headings carry a date (first at line 1)");
	expect(result.out).toContain("records hold current state");
});
