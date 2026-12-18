#!/usr/bin/env bun
// Runs the project-continuity behaviour scenarios: builds each fixture repository, starts a fresh
// Claude Code agent in it with only the prompt, then checks the repository and the transcript.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { type Assertion, parseTranscript, snapshot } from "./harness.ts";
import { SCENARIOS, type Scenario } from "./scenarios.ts";

const REPO = resolve(import.meta.dir, "../../..");
const TIMEOUT_MS = 15 * 60 * 1000;

const USAGE = `Usage: bun tests/project-continuity/behavior/run.ts [options] [scenario ...]

Options:
  --skills-dir DIR     Skill collection the agent gets (default: this repository's skills/).
  --baseline-from DIR  Replace project-continuity and project-inception in the collection with the
                       copies under DIR, linking every other skill unchanged.
  --model MODEL        Model for claude -p (default: opus).
  --effort LEVEL       Reasoning effort for claude -p (default: medium).
  --runs N             Runs per scenario (default: 2).
  --jobs N             Agents running at once (default: 4).
  --out DIR            Where run directories and transcripts go (default: a new temp directory).
  --no-agent           Build fixtures and assert on them without starting an agent.
  --list               List the scenarios.

Scenarios: ${SCENARIOS.map((s) => s.name).join(", ")}`;

type Options = {
	skillsDir: string;
	baselineFrom?: string;
	model: string;
	effort: string;
	runs: number;
	jobs: number;
	out: string;
	agent: boolean;
	scenarios: Scenario[];
};

function parseArgs(args: string[]): Options {
	const options: Options = {
		skillsDir: join(REPO, "skills"),
		model: "opus",
		effort: "medium",
		runs: 2,
		jobs: 4,
		out: "",
		agent: true,
		scenarios: [],
	};
	const value = (index: number) => {
		const next = args[index + 1];
		if (!next) throw new Error(`${args[index]} needs a value\n\n${USAGE}`);
		return next;
	};
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--skills-dir") options.skillsDir = resolve(value(index++));
		else if (arg === "--baseline-from") options.baselineFrom = resolve(value(index++));
		else if (arg === "--model") options.model = value(index++);
		else if (arg === "--effort") options.effort = value(index++);
		else if (arg === "--runs") options.runs = Number(value(index++));
		else if (arg === "--jobs") options.jobs = Number(value(index++));
		else if (arg === "--out") options.out = resolve(value(index++));
		else if (arg === "--no-agent") options.agent = false;
		else if (arg === "--list") {
			console.log(SCENARIOS.map((s) => s.name).join("\n"));
			process.exit(0);
		} else if (arg === "-h" || arg === "--help") {
			console.log(USAGE);
			process.exit(0);
		} else {
			const scenario = SCENARIOS.find((s) => s.name === arg);
			if (!scenario) throw new Error(`unknown scenario or option: ${arg}\n\n${USAGE}`);
			options.scenarios.push(scenario);
		}
	}
	if (!(options.runs >= 1 && options.jobs >= 1)) throw new Error("--runs and --jobs must be at least 1");
	if (options.scenarios.length === 0)
		options.scenarios = SCENARIOS.filter((s) => !(s.currentOnly && options.baselineFrom));
	options.out ||= mkdtempSync(join(tmpdir(), "continuity-behavior-"));
	if (!relative(REPO, options.out).startsWith("..")) throw new Error(`--out must be outside the repository: ${options.out}`);
	return options;
}

/** A collection of symlinks: every skill from `skillsDir`, with the two continuity skills from `baseline`. */
function baselineCollection(skillsDir: string, baseline: string, out: string): string {
	const dir = join(out, "skills");
	mkdirSync(dir, { recursive: true });
	for (const name of readdirSync(skillsDir)) {
		const replaced = ["project-continuity", "project-inception"].includes(name);
		const target = replaced ? join(baseline, name) : join(skillsDir, name);
		if (replaced && !existsSync(target)) throw new Error(`baseline copy missing: ${target}`);
		symlinkSync(target, join(dir, name));
	}
	return dir;
}

/** An isolated HOME that sees only the skill collection and the signed-in account. */
function makeHome(dir: string, skillsDir: string): string {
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

async function runAgent(cwd: string, home: string, prompt: string, options: Options, transcript: string): Promise<string> {
	const child = Bun.spawn(
		[
			"claude",
			"-p",
			prompt,
			"--model",
			options.model,
			"--effort",
			options.effort,
			"--output-format",
			"stream-json",
			"--verbose",
			"--permission-mode",
			"acceptEdits",
			"--allowedTools",
			"Bash",
			"Skill",
		],
		{
			cwd,
			env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, TERM: "dumb", LANG: "C.UTF-8" },
			stdin: "ignore",
			stdout: Bun.file(transcript),
			stderr: Bun.file(`${transcript}.stderr`),
		},
	);
	const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
	const code = await child.exited;
	clearTimeout(timer);
	return code === 0 ? "" : child.signalCode ? `agent stopped by ${child.signalCode} (timeout ${TIMEOUT_MS / 60000} min)` : `agent exited ${code}`;
}

type Result = { scenario: string; run: number; dir: string; assertions: Assertion[]; error: string };

async function runOne(scenario: Scenario, run: number, skillsDir: string, options: Options): Promise<Result> {
	const dir = join(options.out, `${scenario.name}-${run}`);
	const fixture = scenario.build(dir);
	const before = snapshot(fixture);
	writeFileSync(join(dir, "before.json"), `${JSON.stringify({ ...before, files: Object.fromEntries(before.files) }, null, 2)}\n`);
	const prompt = scenario.prompt(fixture);
	writeFileSync(join(dir, "prompt.txt"), `${prompt}\n`);
	const transcriptPath = join(dir, "transcript.jsonl");
	let error = "";
	if (options.agent) error = await runAgent(fixture.repo, makeHome(dir, skillsDir), prompt, options, transcriptPath);
	else writeFileSync(transcriptPath, "");
	const transcript = parseTranscript(readFileSync(transcriptPath, "utf8"));
	error ||= transcript.error;
	const assertions = scenario.assert({ fixture, before, after: snapshot(fixture), transcript });
	const result = { scenario: scenario.name, run, dir, assertions, error };
	writeFileSync(join(dir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
	return result;
}

function report(result: Result): void {
	const id = `${result.scenario}#${result.run}`;
	if (result.error) console.log(`ERROR ${id}: ${result.error}`);
	for (const a of result.assertions) console.log(`${a.pass ? "PASS" : "FAIL"} ${id}: ${a.name}${a.detail ? ` (${a.detail})` : ""}`);
}

function summary(results: Result[], options: Options): void {
	console.log(`\nmodel ${options.model}, effort ${options.effort}, skills ${options.skillsDir}${options.baselineFrom ? ` with baseline from ${options.baselineFrom}` : ""}`);
	console.log(`runs and transcripts: ${options.out}\n`);
	const rows = options.scenarios.map((scenario) => {
		const mine = results.filter((r) => r.scenario === scenario.name);
		const passed = mine.filter((r) => !r.error && r.assertions.every((a) => a.pass)).length;
		const failures = new Map<string, number>();
		for (const r of mine) for (const a of r.assertions) if (!a.pass) failures.set(a.name, (failures.get(a.name) ?? 0) + 1);
		const errors = mine.filter((r) => r.error).length;
		const failing = [...failures].map(([name, n]) => `${name} (${n})`);
		if (errors) failing.push(`agent error (${errors})`);
		return [scenario.name, `${passed}/${mine.length}`, failing.join("; ") || "-"];
	});
	const header = ["scenario", "passed", "failing assertions (runs)"];
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
	const line = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join(" | ")} |`;
	console.log(line(header));
	console.log(line(widths.map((w) => "-".repeat(w))));
	for (const row of rows) console.log(line(row));
}

async function main(): Promise<number> {
	const options = parseArgs(process.argv.slice(2));
	mkdirSync(options.out, { recursive: true });
	const skillsDir = options.baselineFrom ? baselineCollection(options.skillsDir, options.baselineFrom, options.out) : options.skillsDir;
	const jobs = options.scenarios.flatMap((scenario) => Array.from({ length: options.runs }, (_, i) => [scenario, i + 1] as const));
	console.log(`${jobs.length} ${options.agent ? "agent runs" : "fixture checks"} in ${options.out}`);
	const results: Result[] = [];
	let next = 0;
	const worker = async () => {
		while (next < jobs.length) {
			const job = jobs[next++];
			if (!job) break;
			const [scenario, run] = job;
			const result = await runOne(scenario, run, skillsDir, options).catch(
				(error: unknown): Result => ({ scenario: scenario.name, run, dir: "", assertions: [], error: `harness: ${error instanceof Error ? error.message : String(error)}` }),
			);
			report(result);
			results.push(result);
		}
	};
	await Promise.all(Array.from({ length: Math.min(options.jobs, jobs.length) }, worker));
	writeFileSync(join(options.out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
	summary(results, options);
	return results.some((r) => r.error || r.assertions.some((a) => !a.pass)) ? 1 : 0;
}

process.exitCode = await main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	return 2;
});
