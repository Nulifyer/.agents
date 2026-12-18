#!/usr/bin/env bun
// Report how many tokens each skill costs in context, and judge SKILL.md
// against a ceiling for how often the skill is expected to load.

import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_MODEL, tokenCounter } from "../../../lib/tokens.ts";

const CEILINGS = { always: 1500, domain: 3000, occasional: 5000 } as const;
type Tier = keyof typeof CEILINGS;

const USAGE = `Usage: bun scripts/skill-tokens.ts [SKILL_DIR...] [options]

Measures the description, SKILL.md and references of each skill. Without
SKILL_DIR arguments it measures every skill in the collection that holds
this skill.

Options:
  --expect TIER     Judge SKILL.md against the ceiling for TIER:
                    always      loads in most sessions (standing preferences)  ${CEILINGS.always} tokens
                    domain      loads in most sessions of a common workflow   ${CEILINGS.domain} tokens
                    occasional  specialist tool or procedure                  ${CEILINGS.occasional} tokens
  --base REF        Also show SKILL.md tokens at git REF and the change.
  --limit N         Rows to print (default 40). The collection total always covers every skill.
  --model ID        Model whose tokenizer to use (default claude-opus-5-5).
  --key-file PATH   Read the API key from PATH instead of ANTHROPIC_API_KEY.
  --estimate        Skip the API and estimate tokens from character classes.

Exact counts use Anthropic's token-counting endpoint, which runs no model and
is free, though the account needs a positive credit balance. Credentials come
from --key-file, ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN. Without them the
script estimates and marks every number with "~".`;

const DESCRIPTION_WARN = 100;

type Options = {
	dirs: string[];
	expect?: Tier;
	base?: string;
	limit: number;
	model: string;
	keyFile?: string;
	estimate: boolean;
};

function fail(message: string): never {
	process.stderr.write(`skill-tokens: ${message}\n`);
	process.exit(2);
}

export function parseArgs(args: string[]): Options {
	const options: Options = { dirs: [], limit: 40, model: DEFAULT_MODEL, estimate: false };
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		const value = () => args[++i] ?? fail(`${arg} needs a value. Run with --help for usage.`);
		if (arg === "--help" || arg === "-h") {
			console.log(USAGE);
			process.exit(0);
		} else if (arg === "--expect") {
			const tier = value();
			if (!(tier in CEILINGS)) fail(`--expect takes always, domain or occasional, not "${tier}".`);
			options.expect = tier as Tier;
		} else if (arg === "--base") options.base = value();
		else if (arg === "--limit") {
			options.limit = Number(value());
			if (!Number.isInteger(options.limit) || options.limit < 1) fail("--limit takes a positive integer.");
		} else if (arg === "--model") options.model = value();
		else if (arg === "--key-file") options.keyFile = value();
		else if (arg === "--estimate") options.estimate = true;
		else if (arg.startsWith("-")) fail(`unknown option ${arg}. Run with --help for usage.`);
		else options.dirs.push(arg);
	}
	return options;
}

type Skill = { name: string; dir: string; description: string; body: string; references: { file: string; text: string }[] };

function frontmatterDescription(text: string): string {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!match?.[1]) return "";
	const parsed = Bun.YAML.parse(match[1]) as { description?: unknown } | null;
	return typeof parsed?.description === "string" ? parsed.description : "";
}

function markdownFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".md"))
		.map((file) => path.join(dir, file))
		.filter((file) => statSync(file).isFile())
		.sort();
}

async function loadSkill(dir: string): Promise<Skill> {
	const skillFile = path.join(dir, "SKILL.md");
	if (!existsSync(skillFile)) fail(`${dir} has no SKILL.md. Pass a skill directory.`);
	const body = await readFile(skillFile, "utf8");
	const references = await Promise.all(
		markdownFiles(path.join(dir, "references")).map(async (file) => ({ file: path.relative(dir, file).split(path.sep).join("/"), text: await readFile(file, "utf8") })),
	);
	return { name: path.basename(path.resolve(dir)), dir, description: frontmatterDescription(body), body, references };
}

function collectionDirs(): string[] {
	const root = path.resolve(import.meta.dir, "..", "..");
	return readdirSync(root)
		.filter((name) => !name.startsWith(".") && existsSync(path.join(root, name, "SKILL.md")))
		.sort()
		.map((name) => path.join(root, name));
}

function gitRoot(dir: string): string | undefined {
	const top = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--show-toplevel"]);
	return top.exitCode === 0 ? top.stdout.toString().trim() : undefined;
}

/** Exits with a message when REF names no commit in the repository that holds the first tracked skill. */
export function verifyRef(dirs: string[], ref: string): void {
	const root = dirs.map((dir) => gitRoot(path.resolve(dir))).find(Boolean);
	if (!root) return;
	const verify = Bun.spawnSync(["git", "-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
	if (verify.exitCode !== 0) fail(`--base ${ref} is not a commit in ${root}. Pass a branch, tag or commit, such as HEAD or main.`);
}

// New path to old path for every file git reports as renamed since REF, per repository.
const renameCache = new Map<string, Map<string, string>>();

function renamesSince(root: string, ref: string): Map<string, string> {
	let renames = renameCache.get(root);
	if (!renames) {
		renames = new Map();
		const diff = Bun.spawnSync(["git", "-C", root, "diff", "-M", "--name-status", ref]);
		if (diff.exitCode === 0) {
			for (const line of diff.stdout.toString().split("\n")) {
				const [status, from, to] = line.split("\t");
				if (status?.startsWith("R") && from && to) renames.set(to, from);
			}
		}
		renameCache.set(root, renames);
	}
	return renames;
}

// Returns null when the skill is outside git, such as a linked skill from another package, and undefined when it is
// new since REF. A skill git reports as renamed since REF is compared with its old path.
async function atRef(dir: string, ref: string): Promise<string | null | undefined> {
	const absolute = path.resolve(dir, "SKILL.md");
	const root = gitRoot(path.dirname(absolute));
	if (!root) return null;
	const relative = path.relative(root, absolute);
	if (relative.startsWith("..")) return null;
	const posix = relative.split(path.sep).join("/");
	for (const candidate of [posix, renamesSince(root, ref).get(posix)]) {
		if (!candidate) continue;
		const show = Bun.spawnSync(["git", "-C", root, "show", `${ref}:${candidate}`]);
		if (show.exitCode === 0) return show.stdout.toString();
	}
	return undefined;
}

/** A signed change, such as +~7 or -~10. */
export function signedChange(delta: number, format: (value: number) => string): string {
	return `${delta >= 0 ? "+" : "-"}${format(Math.abs(delta))}`;
}

async function pool<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(size, items.length) }, async () => {
			while (next < items.length) {
				const index = next++;
				results[index] = await run(items[index] as T);
			}
		}),
	);
	return results;
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	const dirs = options.dirs.length ? options.dirs : collectionDirs();
	if (options.base) verifyRef(dirs, options.base);
	const skills = await Promise.all(dirs.map(loadSkill));
	const counter = await tokenCounter({ exact: !options.estimate, model: options.model, keyFile: options.keyFile, name: "skill-tokens" });
	const n = (value: number) => `${counter.exact ? "" : "~"}${value.toLocaleString("en-US")}`;

	const rows = await pool(skills, 4, async (skill) => {
		const references = await Promise.all(skill.references.map(async (ref) => ({ file: ref.file, tokens: await counter.count(ref.text) })));
		const largest = references.reduce<{ file: string; tokens: number } | undefined>((a, b) => (!a || b.tokens > a.tokens ? b : a), undefined);
		const old = options.base ? await atRef(skill.dir, options.base) : undefined;
		return {
			skill,
			description: await counter.count(skill.description),
			body: await counter.count(skill.body),
			references: references.reduce((sum, ref) => sum + ref.tokens, 0),
			largest,
			base: old == null ? old : await counter.count(old),
		};
	});
	rows.sort((a, b) => b.body - a.body);

	const header = ["skill", "description", "SKILL.md", ...(options.base ? [`at ${options.base}`, "change"] : []), "references (largest)"];
	if (options.expect) header.push(`${options.expect} ceiling ${CEILINGS[options.expect]}`);
	console.log(header.join("\t"));
	for (const row of rows.slice(0, options.limit)) {
		const cells = [row.skill.name, n(row.description), n(row.body)];
		if (options.base) {
			if (row.base === null) cells.push("untracked", "");
			else if (row.base === undefined) cells.push("new", "");
			else {
				const delta = row.body - row.base;
				const pct = row.base ? ` (${delta >= 0 ? "+" : ""}${Math.round((delta / row.base) * 100)}%)` : "";
				cells.push(n(row.base), `${signedChange(delta, n)}${pct}`);
			}
		}
		cells.push(row.largest ? `${n(row.references)} (${row.largest.file} ${n(row.largest.tokens)})` : "0");
		if (options.expect) cells.push(row.body <= CEILINGS[options.expect] ? "within" : `over by ${n(row.body - CEILINGS[options.expect])}`);
		console.log(cells.join("\t"));
	}
	if (rows.length > options.limit) console.log(`truncated: ${rows.length - options.limit} smaller skills not shown; pass --limit ${rows.length} to list all`);

	const listing = skills.map((skill) => `- ${skill.name}: ${skill.description}`).join("\n");
	console.log(`\nDescriptions as one listing (${skills.length} skills, loaded every session): ${n(await counter.count(listing))} tokens`);
	const long = rows.filter((row) => row.description > DESCRIPTION_WARN).map((row) => `${row.skill.name} ${n(row.description)}`);
	if (long.length) console.log(`Descriptions over ${DESCRIPTION_WARN} tokens: ${long.join(", ")}`);
	if (!counter.exact) console.log("Estimates (~) come from lib/tokens.ts. Measure exactly before acting on a number near a ceiling.");
}

if (import.meta.main) {
	try {
		await main();
	} catch (error) {
		fail(error instanceof Error ? error.message.replace(/^skill-tokens: /, "") : String(error));
	}
}
