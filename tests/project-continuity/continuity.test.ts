import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const validator = resolve("skills/project-continuity/scripts/continuity.ts");
const bootstrap = resolve("skills/project-inception/scripts/bootstrap.ts");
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

function run(script: string, root: string, command: string[] = ["validate"]) {
	const result = Bun.spawnSync([process.execPath, script, ...command, "--project-root", root]);
	return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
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
- [Database](work/database.md): Morgan owns schema migration.
- [API](work/api.md#current-state): Alex owns the endpoint.
- [Rollout](https://example.com/issues/3): awaiting integration.
## Next action

Prepare integration after both task acceptance checks pass.
## Blockers
Rollout depends on integration; database and API tasks may continue.
## Verification
Each task owns its evidence; project acceptance is pending.
`;

function project(root: string, status = singleStatus) {
	write(root, "AGENTS.md", "# Existing repository rules\nKeep user notes.\n");
	for (const [name, headings] of Object.entries({
		"README.md": ["Maintenance rules"],
		"PLAN.md": ["Goal", "Success conditions", "Scope", "Product boundaries", "Architecture boundaries", "Phases", "Open planning questions"],
		"DECISIONS.md": ["Binding decisions", "Open decisions", "Superseded decisions"],
		"TESTING.md": ["Evidence standard", "Fast checks", "Full checks", "Environment", "Known gaps"],
	})) {
		write(root, `.agents/${name}`, headings.map((heading) => `## ${heading}\nRecorded project context.\n`).join("\n"));
	}
	write(root, ".agents/STATUS.md", status);
}

test("compactness warns by tokens, so a few long lines still count", () => {
	const root = workspace();
	project(root);
	const decision = `- ${"The importer keeps each source record whole and records its checksum. ".repeat(30)}\n`;
	write(root, ".agents/DECISIONS.md", `## Binding decisions\n${decision.repeat(20)}\n## Open decisions\nNone.\n\n## Superseded decisions\nNone.\n`);
	const result = run(validator, root);
	expect(result.code).toBe(0);
	expect(result.out).toMatch(/DECISIONS\.md: ~[\d,]+ tokens exceeds the 5,000-token review threshold/);
});

test("single-task status remains valid and requires a nonempty next action", () => {
	const root = workspace();
	project(root);
	expect(run(validator, root).code).toBe(0);
	write(root, ".agents/STATUS.md", singleStatus.replace("Run the import fixture.", ""));
	const result = run(validator, root);
	expect(result.code).toBe(2);
	expect(result.out).toContain("Next action");
});

test("parallel status checks only linked task files and allows independent work", () => {
	const root = workspace();
	project(root, parallelStatus);
	write(root, ".agents/work/database.md", "# Database\nStatus: active\nNext action: run the migration fixture.\n");
	write(root, ".agents/work/api.md", "# API\nStatus: active\nNext action: verify the endpoint.\n");
	write(root, ".agents/work/historical.md", "# Historical\nStatus: blocked\nIntentionally unlinked.\n");
	expect(run(validator, root).code).toBe(0);
	rmSync(join(root, ".agents/work/api.md"));
	const result = run(validator, root);
	expect(result.code).toBe(2);
	expect(result.out).toContain("work/api.md");
	expect(result.out).not.toContain("historical.md");
	expect(result.out).not.toContain("example.com");
});

test("inline task links accept angle destinations and check titled missing files", () => {
	const root = workspace();
	const original = "[API](work/api.md#current-state)";
	write(root, ".agents/work/database.md", "# Database\nStatus: active\n");
	write(root, ".agents/work/api.md", "# API\nStatus: active\n");
	write(root, ".agents/work/API notes.md", "# API notes\nStatus: active\n");
	for (const link of [
		'[API](work/api.md "API task")',
		"[API](<work/api.md>)",
		'[API](<work/API notes.md> "API task")',
		"[API](work/API%20notes.md)",
	]) {
		project(root, parallelStatus.replace(original, link));
		expect(run(validator, root).code).toBe(0);
	}
	for (const link of ['[API](work/missing.md "API task")', "[API](<work/missing.md>)"]) {
		project(root, parallelStatus.replace(original, link));
		const result = run(validator, root);
		expect(result.code).toBe(2);
		expect(result.out).toContain("work/missing.md");
	}
});

test("status needs either single-task sections or an active-task view", () => {
	const root = workspace();
	project(root, singleStatus.replace(/## Current batch[\s\S]*?## Next action/, "## Next action"));
	expect(run(validator, root).code).toBe(2);
	project(root, parallelStatus.replace(/## Active tasks[\s\S]*?## Next action/, "## Active tasks\n\n## Next action"));
	expect(run(validator, root).code).toBe(2);
});

const upkeep = `# Upkeep

| Item | Version | Checked | Check for new | Note |
| --- | --- | --- | --- | --- |
| web-tree-sitter | 0.25.10 | 2026-12-17 | npm | bump with tree-sitter-wasm |
| sqlgo docs | v0.10.0 | 2026-12-17 | \`sqlgo update --check\` |  |
`;

test("upkeep table is optional and checked when present", () => {
	const root = workspace();
	project(root);
	expect(run(validator, root).code).toBe(0);
	write(root, ".agents/UPKEEP.md", upkeep);
	expect(run(validator, root).code).toBe(0);
	write(root, ".agents/UPKEEP.md", upkeep.replace("| Note |", "| Notes |"));
	expect(run(validator, root).out).toContain("missing table header");
});

test("upkeep rows need four filled cells and a real date", () => {
	const root = workspace();
	project(root);
	for (const [row, message] of [
		["| x | 1.0 | 2026-02-30 | npm |  |", "not a YYYY-MM-DD date"],
		["| x | 1.0 | 17/12/2026 | npm |  |", "not a YYYY-MM-DD date"],
		["| x |  | 2026-12-17 | npm |  |", "'Version' is empty"],
		["| x | 1.0 | 2026-12-17 |", "expected 5"],
	] as const) {
		write(root, ".agents/UPKEEP.md", `${upkeep}${row}\n`);
		const result = run(validator, root);
		expect(result.code).toBe(2);
		expect(result.out).toContain(message);
		expect(result.out).toContain("UPKEEP.md:7");
	}
});

test("ledgers without project records are checked alone and not bootstrapped", () => {
	const root = workspace();
	write(root, ".agents/work/import.md", "# Import\nStatus: active\nNext action: inspect the fixture.\n");
	const result = run(validator, root);
	expect(result.code).toBe(0);
	expect(result.out).not.toContain("missing");
	expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
	expect(existsSync(join(root, ".agents/PLAN.md"))).toBe(false);
	write(root, ".agents/work/import.md", "# Import\nNext action: inspect the fixture.\n");
	const missing = run(validator, root);
	expect(missing.code).toBe(2);
	expect(missing.out).toContain(".agents/work/import.md: missing 'Status:' line");
	expect(missing.out).not.toContain("AGENTS.md");
});

test("an upkeep table without project records is checked alone", () => {
	const root = workspace();
	write(root, ".agents/UPKEEP.md", upkeep);
	const result = run(validator, root);
	expect(result.code).toBe(0);
	expect(result.out).not.toContain("missing");
	write(root, ".agents/UPKEEP.md", upkeep.replace("2026-12-17 | npm", "17/12/2026 | npm"));
	const invalid = run(validator, root);
	expect(invalid.code).toBe(2);
	expect(invalid.out).toContain("not a YYYY-MM-DD date");
	expect(invalid.out).not.toContain("AGENTS.md");
});

test("a full layout still reports missing records beside its ledgers", () => {
	const root = workspace();
	project(root);
	write(root, ".agents/work/import.md", "# Import\nStatus: active\n");
	rmSync(join(root, "AGENTS.md"));
	rmSync(join(root, ".agents/TESTING.md"));
	const result = run(validator, root);
	expect(result.code).toBe(2);
	expect(result.out).toContain("missing repository-root AGENTS.md");
	expect(result.out).toContain("missing .agents/TESTING.md");
	expect(result.out).not.toContain("import.md");
});

test("every top-level ledger needs an exact status value", () => {
	const root = workspace();
	project(root);
	write(root, ".agents/work/notes/research.md", "No status needed in a task folder.\n");
	for (const status of ["active", "blocked", "complete", "dropped"]) {
		write(root, ".agents/work/import.md", `# Import\nStatus: ${status}\n`);
		expect(run(validator, root).code).toBe(0);
	}
	for (const status of ["done", "active (audit finished)", "Active", "active | blocked | complete | dropped", ""]) {
		write(root, ".agents/work/import.md", `# Import\nStatus: ${status}\n`);
		const result = run(validator, root);
		expect(result.code).toBe(2);
		expect(result.out).toContain(`.agents/work/import.md: Status '${status}' is not exactly one of`);
	}
	expect(run(validator, root).out).not.toContain("research.md");
});

test("a closed ledger still in work/ warns to retire it", () => {
	const root = workspace();
	project(root);
	write(root, ".agents/work/import.md", "# Import\nStatus: complete\n");
	write(root, ".agents/work/export.md", "# Export\nStatus: dropped\n");
	write(root, ".agents/archive/old.md", "# Old\nStatus: complete\n");
	const result = run(validator, root);
	expect(result.code).toBe(0);
	expect(result.out).toContain("WARNING: .agents/work/import.md: Status is complete but the ledger is still in work/; retire it to .agents/archive/");
	expect(result.out).toContain("WARNING: .agents/work/export.md: Status is dropped");
	expect(result.out).not.toContain("old.md");
});

test("a ledger over 4,000 estimated tokens warns", () => {
	const root = workspace();
	project(root);
	const finding = "- The importer keeps each source record whole and records its checksum.\n";
	write(root, ".agents/work/import.md", `# Import\nStatus: active\n\n## Findings\n${finding.repeat(150)}`);
	expect(run(validator, root).out).not.toContain("token");
	write(root, ".agents/work/import.md", `# Import\nStatus: active\n\n## Findings\n${finding.repeat(400)}`);
	const result = run(validator, root);
	expect(result.code).toBe(0);
	expect(result.out).toMatch(/WARNING: \.agents\/work\/import\.md: ~[\d,]+ tokens exceeds the 4,000-token review threshold/);
});

test("two or more dated headings in status or a ledger warn", () => {
	const root = workspace();
	project(root, `${singleStatus}\n## Update 2026-11-02\nShipped.\n`);
	write(root, ".agents/work/import.md", "# Import\nStatus: active\n\n## Session 2026-11-01\nDid a thing.\n");
	expect(run(validator, root).out).not.toContain("headings carry a date");
	project(root, `${singleStatus}\n## Update 2026-11-02\nShipped.\n### Release v1 (2026-11-03)\nShipped.\n\n\`\`\`text\n# 2026-11-04 not a heading\n\`\`\`\n`);
	write(root, ".agents/work/import.md", "# Import 2026-10-30\nStatus: active\n\n## Session 2026-11-01\nDid a thing.\n");
	const result = run(validator, root);
	expect(result.code).toBe(0);
	expect(result.out).toContain("WARNING: .agents/STATUS.md: 2 headings carry a date");
	expect(result.out).toContain("WARNING: .agents/work/import.md: 2 headings carry a date (first at line 1)");
	expect(result.out).toContain("records hold current state");
});

test("a superseded row under Binding decisions warns", () => {
	const root = workspace();
	project(root);
	const decisions = (binding: string) =>
		`## Binding decisions\n| ID | Decision | Superseded by |\n| --- | --- | --- |\n${binding}\n## Open decisions\nNone.\n\n## Superseded decisions\n| D1 | Old choice, superseded by D2 | |\n`;
	write(root, ".agents/DECISIONS.md", decisions("| D2 | Keep records whole | |\n"));
	expect(run(validator, root).out).not.toContain("superseded");
	write(root, ".agents/DECISIONS.md", decisions("| D2 | Keep records whole | |\n| D3 | Old format (SUPERSEDED by D4) | |\n"));
	const result = run(validator, root);
	expect(result.code).toBe(0);
	expect(result.out).toContain(
		"WARNING: .agents/DECISIONS.md: 1 row under Binding decisions marked superseded (line 5); move it under Superseded decisions",
	);
	write(root, ".agents/DECISIONS.md", "## Binding decisions\n- D2: keep records whole.\n- D3: old format. Superseded by D4.\n\n## Open decisions\nNone.\n\n## Superseded decisions\n- D1: old choice, superseded by D2.\n");
	expect(run(validator, root).out).toContain("1 row under Binding decisions marked superseded (line 3)");
});

test("clean installed scripts reject scaffold state and preserve existing records", () => {
	const install = workspace();
	const installedValidator = join(install, "project-continuity/scripts/continuity.ts");
	const installedBootstrap = join(install, "project-inception/scripts/bootstrap.ts");
	for (const [source, destination] of [[validator, installedValidator], [bootstrap, installedBootstrap]] as const) {
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(source, destination);
	}
	const root = workspace();
	expect(run(installedBootstrap, root, []).code).toBe(0);
	expect(run(installedValidator, root).code).toBe(2);
	project(root, parallelStatus);
	write(root, ".agents/work/database.md", "# Database task\nStatus: active\n");
	write(root, ".agents/work/api.md", "# API task\nStatus: active\n");
	const before = readFileSync(join(root, ".agents/STATUS.md"), "utf8");
	expect(run(installedBootstrap, root, []).code).toBe(0);
	expect(readFileSync(join(root, ".agents/STATUS.md"), "utf8")).toBe(before);
	expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain("Keep user notes.");
	expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
	expect(run(installedValidator, root).code).toBe(0);
});

test("bootstrap keeps an existing CLAUDE.md and asks for the AGENTS.md import", () => {
	const root = workspace();
	write(root, "CLAUDE.md", "# Own rules\n");
	const result = run(bootstrap, root, []);
	expect(result.code).toBe(0);
	expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("# Own rules\n");
	expect(result.out).toContain("@AGENTS.md");
	write(root, "CLAUDE.md", "# Own rules\n@AGENTS.md\n");
	expect(run(bootstrap, root, []).out).not.toContain("NOTICE: add a line containing @AGENTS.md");
});
