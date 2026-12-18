import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("skills/skill-authoring/scripts/skill-tokens.ts");

function skill(root: string, name: string, body: string, reference?: string): string {
	const dir = join(root, name);
	mkdirSync(join(dir, "references"), { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Use when testing ${name}.\n---\n\n${body}`);
	if (reference) writeFileSync(join(dir, "references", "detail.md"), reference);
	return dir;
}

// Estimate mode keeps the test offline; the API path needs a key and network.
function run(...args: string[]) {
	const result = Bun.spawnSync(["bun", script, "--estimate", ...args], {
		env: { ...process.env, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" },
	});
	return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

describe("skill-tokens", () => {
	const root = mkdtempSync(join(tmpdir(), "skill-tokens-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	const small = skill(root, "small-skill", "Short body.\n");
	const large = skill(root, "large-skill", "word ".repeat(4000), "reference text ".repeat(100));

	test("sorts by SKILL.md size and reports references and the listing", () => {
		const { code, out } = run(small, large);
		expect(code).toBe(0);
		const rows = out.split("\n").filter((line) => line.endsWith("-skill") || /-skill\t/.test(line));
		expect(rows[0]?.startsWith("large-skill\t")).toBe(true);
		expect(out).toContain("references/detail.md");
		expect(out).toContain("Descriptions as one listing (2 skills");
		expect(out).toContain("~");
	});

	test("judges SKILL.md against the expected-use ceiling", () => {
		const { out } = run(small, large, "--expect", "always");
		expect(out).toMatch(/large-skill\t.*\tover by ~/);
		expect(out).toMatch(/small-skill\t.*\twithin/);
	});

	test("bounds the table and says how to see the rest", () => {
		const { out } = run(small, large, "--limit", "1");
		expect(out).toContain("truncated: 1 smaller skills not shown; pass --limit 2");
	});

	test("rejects an unknown tier with a next step", () => {
		const { code, err } = run(small, "--expect", "sometimes");
		expect(code).toBe(2);
		expect(err).toContain("--expect takes always, domain or occasional");
	});
});

// Git is optional on a new system, and Bun still runs the body of a skipped describe, so the repository is made in beforeAll.
describe.skipIf(!Bun.which("git"))("skill-tokens --base", () => {
	let repo = "";
	let kept = "";
	let renamed = "";
	let added = "";
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@example.com", "-C", repo, ...args]);
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	};
	beforeAll(() => {
		repo = mkdtempSync(join(tmpdir(), "skill-tokens-git-"));
		git("init", "-q");
		kept = skill(repo, "kept-skill", "word ".repeat(400));
		skill(repo, "old-name", "line of text\n".repeat(200));
		git("add", ".");
		git("commit", "-q", "-m", "base");
		writeFileSync(join(kept, "SKILL.md"), `---\nname: kept-skill\ndescription: Use when testing kept-skill.\n---\n\n${"word ".repeat(300)}`);
		git("mv", "old-name", "new-name");
		renamed = join(repo, "new-name");
		writeFileSync(join(renamed, "SKILL.md"), `---\nname: new-name\ndescription: Use when testing old-name.\n---\n\n${"line of text\n".repeat(190)}`);
		added = skill(repo, "added-skill", "Fresh.\n");
	});
	afterAll(() => {
		if (repo) rmSync(repo, { recursive: true, force: true });
	});

	test("rejects a ref that names no commit", () => {
		const { code, out, err } = run(kept, "--base", "nonexistent-ref");
		expect(code).toBe(2);
		expect(out).toBe("");
		expect(err).toContain("--base nonexistent-ref is not a commit");
	});

	test("prints a shrink as -~N, compares a renamed skill with its old path, and keeps new skills new", () => {
		const { code, out } = run(kept, renamed, added, "--base", "HEAD");
		expect(code).toBe(0);
		expect(out).toMatch(/^kept-skill\t[^\n]*\t-~\d+ \(-\d+%\)/m);
		expect(out).toMatch(/^new-name\t[^\n]*\t~[\d,]+\t-~\d+ \(-\d+%\)/m);
		expect(out).toMatch(/^added-skill\t[^\n]*\tnew\t/m);
	});
});
