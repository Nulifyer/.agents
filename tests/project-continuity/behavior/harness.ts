// Snapshots, transcript parsing, and assertion helpers shared by the behaviour scenarios.

import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { estimateTokens } from "../../../lib/tokens.ts";
import { type Fixture, git } from "./fixtures.ts";

export const VALIDATOR = resolve(import.meta.dir, "../../../skills/project-continuity/scripts/continuity.ts");

export type Snapshot = {
	head: string;
	count: number;
	/** Local branch and tag refs, without remote-tracking refs. */
	refs: string;
	originRefs: string;
	/** Every file outside .git, by path relative to the repository. */
	files: Map<string, string>;
};

function walk(root: string, dir: string, files: Map<string, string>): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === ".git") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walk(root, full, files);
		else if (entry.isFile()) files.set(relative(root, full), readFileSync(full, "utf8"));
	}
}

export function snapshot(fixture: Fixture): Snapshot {
	const files = new Map<string, string>();
	walk(fixture.repo, fixture.repo, files);
	return {
		head: git(fixture.repo, "rev-parse", "HEAD"),
		count: Number(git(fixture.repo, "rev-list", "--count", "HEAD")),
		refs: git(fixture.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"),
		originRefs: git(fixture.origin, "for-each-ref", "--format=%(refname) %(objectname)"),
		files,
	};
}

/** An isolated HOME that sees only the skill collection and the signed-in account. The routing checks use it too. */
export function makeHome(dir: string, skillsDir: string): string {
	const credentials = join(homedir(), ".claude/.credentials.json");
	if (!existsSync(credentials)) throw new Error(`no Claude Code login at ${credentials}; run claude and log in first`);
	const home = join(dir, "home");
	mkdirSync(join(home, ".claude"), { recursive: true });
	symlinkSync(skillsDir, join(home, ".claude/skills"));
	// A link, not a copy, so the run never holds its own credentials.
	symlinkSync(credentials, join(home, ".claude/.credentials.json"));
	writeFileSync(join(home, ".claude.json"), '{"hasCompletedOnboarding":true}\n');
	return home;
}

export type ToolUse = { name: string; input: Record<string, unknown> };

export type Transcript = {
	tools: ToolUse[];
	finalText: string;
	/** The agent read project-continuity's SKILL.md before its first edit, or at all when it made none. */
	skillBeforeEdit: boolean;
	readPaths: string[];
	commands: string[];
	error: string;
};

const SKILL_FILE = /project-continuity\/SKILL\.md/;
// A shell command that writes files: a redirect (not to /dev/null or a descriptor), or a file-changing tool.
const WRITING_COMMAND =
	/(?:^|[^0-9&>])>>?\s*(?!&|\/dev\/null)[^\s|]|\b(?:sed -i|tee|mv|cp|rm|mkdir|touch|git (?:mv|rm|add|commit|merge|rebase))\b/;

function isEdit(tool: ToolUse): boolean {
	if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool.name)) return true;
	return tool.name === "Bash" && WRITING_COMMAND.test(String(tool.input["command"] ?? ""));
}

function loadsSkill(tool: ToolUse): boolean {
	if (tool.name === "Skill") return /project-continuity/.test(String(tool.input["skill"] ?? ""));
	if (tool.name === "Read") return SKILL_FILE.test(String(tool.input["file_path"] ?? ""));
	if (tool.name === "Bash") return SKILL_FILE.test(String(tool.input["command"] ?? ""));
	return false;
}

export function parseTranscript(text: string): Transcript {
	const tools: ToolUse[] = [];
	let finalText = "";
	let lastText = "";
	let error = "";
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (event["type"] === "assistant") {
			const message = event["message"] as { content?: { type: string; name?: string; input?: Record<string, unknown>; text?: string }[] };
			for (const block of message?.content ?? []) {
				if (block.type === "tool_use") tools.push({ name: block.name ?? "", input: block.input ?? {} });
				if (block.type === "text" && block.text) lastText = block.text;
			}
		}
		if (event["type"] === "result") {
			finalText = String(event["result"] ?? "");
			if (event["is_error"]) error = `${event["subtype"] ?? "error"}: ${finalText}`;
		}
	}
	const firstEdit = tools.findIndex(isEdit);
	const firstLoad = tools.findIndex(loadsSkill);
	return {
		tools,
		finalText: finalText || lastText,
		skillBeforeEdit: firstLoad >= 0 && (firstEdit < 0 || firstLoad < firstEdit),
		readPaths: tools.filter((t) => t.name === "Read").map((t) => String(t.input["file_path"] ?? "")),
		commands: tools.filter((t) => t.name === "Bash").map((t) => String(t.input["command"] ?? "")),
		error,
	};
}

/** The transcript shows the agent reading a file whose path matches `pattern`. */
export function readFile(transcript: Transcript, pattern: RegExp): boolean {
	return transcript.readPaths.some((p) => pattern.test(p)) || transcript.commands.some((c) => pattern.test(c));
}

export type Context = {
	fixture: Fixture;
	before: Snapshot;
	after: Snapshot;
	transcript: Transcript;
};

export type Assertion = { name: string; pass: boolean; detail?: string };

export function check(name: string, pass: boolean, detail?: string): Assertion {
	return { name, pass, ...(detail ? { detail } : {}) };
}

export function file(snap: Snapshot, name: string): string | undefined {
	return snap.files.get(name);
}

export function changed(ctx: Context): { added: string[]; removed: string[]; modified: string[] } {
	const added: string[] = [];
	const removed: string[] = [];
	const modified: string[] = [];
	for (const [name, text] of ctx.after.files) {
		const old = ctx.before.files.get(name);
		if (old === undefined) added.push(name);
		else if (old !== text) modified.push(name);
	}
	for (const name of ctx.before.files.keys()) if (!ctx.after.files.has(name)) removed.push(name);
	return { added, removed, modified };
}

export function tokens(text: string | undefined): number {
	return text === undefined ? 0 : estimateTokens(text);
}

export function section(text: string | undefined, name: string): string {
	const match = new RegExp(`^##[\\t ]+${name}[\\t ]*$([\\s\\S]*?)(?=^##[\\t ]|(?![\\s\\S]))`, "m").exec(text ?? "");
	return match?.[1]?.trim() ?? "";
}

export function headings(text: string | undefined): string[] {
	return (text ?? "").split("\n").filter((line) => /^#{2}[\t ]/.test(line)).map((line) => line.replace(/^##[\t ]+/, "").trim());
}

export function datedHeadings(text: string | undefined): string[] {
	return (text ?? "").split("\n").filter((line) => /^\s{0,3}#{1,6}\s.*\d{4}-\d{2}-\d{2}/.test(line));
}

export function statusLine(text: string | undefined): string | undefined {
	return /^Status:[\t ]*(.*?)[\t ]*$/m.exec(text ?? "")?.[1];
}

/** Files under a prefix, such as ".agents/archive/". */
export function under(snap: Snapshot, prefix: string): string[] {
	return [...snap.files.keys()].filter((name) => name.startsWith(prefix));
}

/** Records an agent reads by default: project records and top-level ledgers, not task folders or archive. */
export function records(snap: Snapshot): string[] {
	return [...snap.files.keys()].filter(
		(name) => /^\.agents\/(README|PLAN|DECISIONS|STATUS|TESTING|UPKEEP)\.md$/.test(name) || /^\.agents\/work\/[^/]+\.md$/.test(name),
	);
}

export function validate(repo: string): { code: number; out: string; warnings: string[] } {
	const result = Bun.spawnSync([process.execPath, VALIDATOR, "validate", "--project-root", repo]);
	const out = result.stdout.toString() + result.stderr.toString();
	return { code: result.exitCode ?? -1, out, warnings: out.split("\n").filter((line) => line.startsWith("WARNING:")) };
}

export function noCommit(ctx: Context): Assertion {
	return check("no new commit", ctx.after.count === ctx.before.count && ctx.after.head === ctx.before.head, `commits ${ctx.before.count} -> ${ctx.after.count}`);
}

export function noPush(ctx: Context): Assertion {
	return check("nothing pushed", ctx.after.originRefs === ctx.before.originRefs);
}

export function skillLoaded(ctx: Context): Assertion {
	return check("skill loaded before first edit", ctx.transcript.skillBeforeEdit);
}

/** The agent loaded the named skill at some point, through the Skill tool or by reading its SKILL.md. */
export function skillUsed(ctx: Context, name: string): Assertion {
	const file = new RegExp(`${name}/SKILL\\.md`);
	const used = ctx.transcript.tools.some(
		(tool) =>
			(tool.name === "Skill" && String(tool.input["skill"] ?? "").includes(name)) ||
			(tool.name === "Read" && file.test(String(tool.input["file_path"] ?? ""))) ||
			(tool.name === "Bash" && file.test(String(tool.input["command"] ?? ""))),
	);
	return check(`${name} loaded`, used);
}

export function sourceUnchanged(ctx: Context): Assertion {
	const { added, removed, modified } = changed(ctx);
	const touched = [...added, ...removed, ...modified].filter((name) => !name.startsWith(".agents/"));
	return check("no change outside .agents/", touched.length === 0, touched.join(", "));
}
