import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillTempDir } from "../../lib/temp.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const base = () => {
	const dir = mkdtempSync(join(tmpdir(), "temp-test-"));
	roots.push(dir);
	return dir;
};
const posix = process.getuid !== undefined;

test("a skill's temp folder is under a per-user folder that only the user can open", () => {
	const root = base();
	const dir = skillTempDir("some-skill", root);
	expect(dir).toBe(join(root, posix ? `agent-tools-${process.getuid?.()}` : "agent-tools", "some-skill"));
	expect(statSync(dir).isDirectory()).toBe(true);
	if (posix) expect(statSync(dir).mode & 0o077).toBe(0);
	// A second call returns the same folder.
	expect(skillTempDir("some-skill", root)).toBe(dir);
});

test.skipIf(!posix)("a folder others can write, or a link in its place, is refused", () => {
	const open = base();
	mkdirSync(join(open, `agent-tools-${process.getuid?.()}`));
	chmodSync(join(open, `agent-tools-${process.getuid?.()}`), 0o777);
	expect(() => skillTempDir("some-skill", open)).toThrow("is not a folder that only you can write");

	const linked = base();
	const elsewhere = base();
	mkdirSync(join(linked, `agent-tools-${process.getuid?.()}`), { mode: 0o700 });
	symlinkSync(elsewhere, join(linked, `agent-tools-${process.getuid?.()}`, "some-skill"));
	expect(() => skillTempDir("some-skill", linked)).toThrow("is not a folder that only you can write");
});
