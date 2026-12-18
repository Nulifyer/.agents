#!/usr/bin/env bun
// Routing checks: starts a fresh Claude Code agent per prompt with the whole skill collection installed,
// then checks which skills it loaded and, for cases that run the scripts, what it ran and answered.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { makeHome, parseTranscript } from "../project-continuity/behavior/harness.ts";
import { CASES, type Case } from "./cases.ts";
import { addRealFiles, buildRepo } from "./fixtures.ts";

const REPO = resolve(import.meta.dir, "../..");
// A case that only checks loading stops after a few turns; one that runs the scripts gets room to finish.
const TURNS = { load: 4, exec: 16 };
const TIMEOUT_MS = { load: 4 * 60 * 1000, exec: 8 * 60 * 1000 };

const USAGE = `Usage: bun tests/routing/run.ts [options] [case ...]

Options:
  --skills-dir DIR  Skill collection the agent gets (default: this repository's skills/).
  --model MODEL     Model for claude -p (default: opus).
  --effort LEVEL    Reasoning effort for claude -p (default: medium).
  --runs N          Runs per case (default: 2).
  --jobs N          Agents running at once (default: 6).
  --out DIR         Where run directories and transcripts go (default: a new temp directory).
  --list            List the cases with their prompts.

A case argument is a case id, or a prefix ending in "-" such as doc- or use-.`;

type Options = { skillsDir: string; model: string; effort: string; runs: number; jobs: number; out: string; cases: Case[] };

function parseArgs(args: string[]): Options {
	const options: Options = { skillsDir: join(REPO, "skills"), model: "opus", effort: "medium", runs: 2, jobs: 6, out: "", cases: [] };
	const value = (index: number) => {
		const next = args[index + 1];
		if (!next) throw new Error(`${args[index]} needs a value\n\n${USAGE}`);
		return next;
	};
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--skills-dir") options.skillsDir = resolve(value(index++));
		else if (arg === "--model") options.model = value(index++);
		else if (arg === "--effort") options.effort = value(index++);
		else if (arg === "--runs") options.runs = Number(value(index++));
		else if (arg === "--jobs") options.jobs = Number(value(index++));
		else if (arg === "--out") options.out = resolve(value(index++));
		else if (arg === "--list") {
			console.log(CASES.map((c) => `${c.id}\t${c.prompt}`).join("\n"));
			process.exit(0);
		} else if (arg === "-h" || arg === "--help") {
			console.log(USAGE);
			process.exit(0);
		} else {
			const found = CASES.filter((c) => (arg.endsWith("-") ? c.id.startsWith(arg) : c.id === arg));
			if (found.length === 0) throw new Error(`unknown case or option: ${arg}. --list prints the case ids`);
			options.cases.push(...found.filter((c) => !options.cases.includes(c)));
		}
	}
	if (!(options.runs >= 1 && options.jobs >= 1)) throw new Error("--runs and --jobs must be at least 1");
	if (options.cases.length === 0) options.cases = CASES;
	options.out ||= mkdtempSync(join(tmpdir(), "routing-"));
	if (!relative(REPO, options.out).startsWith("..")) throw new Error(`--out must be outside the repository: ${options.out}`);
	return options;
}

type Result = { id: string; run: number; pass: boolean; why: string; skills: string[]; commands: string[]; answer: string };

/** The skills the agent loaded, in order: through the Skill tool, or by reading a SKILL.md itself. */
function loadedSkills(tools: { name: string; input: Record<string, unknown> }[]): string[] {
	const skills: string[] = [];
	for (const tool of tools) {
		if (tool.name === "Skill") skills.push(String(tool.input["skill"] ?? ""));
		const read = /skills\/([^/]+)\/SKILL\.md$/.exec(String(tool.input["file_path"] ?? ""))?.[1];
		if (tool.name === "Read" && read) skills.push(read);
	}
	return [...new Set(skills.filter(Boolean))];
}

async function runOne(c: Case, run: number, options: Options): Promise<Result> {
	const dir = join(options.out, `${c.id}-${run}`);
	const repo = join(dir, "repo");
	mkdirSync(repo, { recursive: true });
	buildRepo(repo);
	if (c.real || c.exec) addRealFiles(repo, join(options.out, "real-files"));
	const kind = c.exec ? "exec" : "load";
	const transcriptPath = join(dir, "transcript.jsonl");
	const child = Bun.spawn(
		[
			"claude",
			"-p",
			c.prompt,
			"--model",
			options.model,
			"--effort",
			options.effort,
			"--output-format",
			"stream-json",
			"--verbose",
			"--max-turns",
			String(TURNS[kind]),
			"--allowedTools",
			"Skill",
			"Read",
			"Glob",
			"Grep",
			...(c.exec ? ["Bash"] : []),
		],
		{
			cwd: repo,
			env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: makeHome(dir, options.skillsDir), TERM: "dumb", LANG: "C.UTF-8" },
			stdin: "ignore",
			stdout: Bun.file(transcriptPath),
			stderr: Bun.file(`${transcriptPath}.stderr`),
		},
	);
	const timer = setTimeout(() => child.kill(), TIMEOUT_MS[kind]);
	await child.exited;
	clearTimeout(timer);

	const text = readFileSync(transcriptPath, "utf8");
	const transcript = parseTranscript(text);
	const skills = loadedSkills(transcript.tools);
	// A plugin skill is named plugin:skill. A wanted skill matches only its own name.
	const missing = (c.want ?? []).filter((s) => !skills.includes(s));
	const forbidden = (c.not ?? []).filter((s) => skills.includes(s));
	const noCmd = (c.cmd ?? []).filter((re) => !transcript.commands.some((b) => re.test(b)));
	const badCmd = (c.notCmd ?? []).filter((re) => transcript.commands.some((b) => re.test(b)));
	const badRead = (c.notRead ?? []).filter((re) => transcript.readPaths.some((r) => re.test(r)));
	const badAnswer = c.answer !== undefined && !c.answer.test(transcript.finalText);
	const why = [
		text.trim() ? "" : child.signalCode ? `agent stopped by ${child.signalCode}` : "no output",
		missing.length ? `did not load ${missing.join(", ")}` : "",
		forbidden.length ? `loaded ${forbidden.join(", ")}` : "",
		noCmd.length ? `no command matched ${noCmd.join(" ")}` : "",
		badCmd.length ? `ran a command matching ${badCmd.join(" ")}` : "",
		badRead.length ? `read a file matching ${badRead.join(" ")}` : "",
		badAnswer ? `answer does not match ${c.answer}` : "",
	].filter(Boolean);
	return { id: c.id, run, pass: why.length === 0, why: why.join("; "), skills, commands: transcript.commands, answer: transcript.finalText };
}

function summary(results: Result[], options: Options): void {
	const passed = results.filter((r) => r.pass).length;
	console.log(`\n${passed} of ${results.length} runs passed. model ${options.model}, effort ${options.effort}, skills ${options.skillsDir}`);
	console.log(`runs and transcripts: ${options.out}\n`);
	const rows = options.cases.map((c) => {
		const mine = results.filter((r) => r.id === c.id).sort((a, b) => a.run - b.run);
		return [c.id, `${mine.filter((r) => r.pass).length}/${mine.length}`, mine.map((r) => r.skills.join("+") || "-").join(" | ")];
	});
	const header = ["case", "passed", "skills loaded, per run"];
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
	const line = (cells: string[]) => `| ${cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(" | ")} |`;
	console.log(line(header));
	console.log(line(widths.map((w) => "-".repeat(w))));
	for (const row of rows) console.log(line(row));
}

async function main(): Promise<number> {
	const options = parseArgs(process.argv.slice(2));
	mkdirSync(options.out, { recursive: true });
	const jobs = options.cases.flatMap((c) => Array.from({ length: options.runs }, (_, i) => [c, i + 1] as const));
	console.log(`${jobs.length} agent runs in ${options.out}`);
	const results: Result[] = [];
	let next = 0;
	const worker = async () => {
		while (next < jobs.length) {
			const job = jobs[next++];
			if (!job) break;
			const [c, run] = job;
			const result = await runOne(c, run, options).catch(
				(error: unknown): Result => ({ id: c.id, run, pass: false, why: `harness: ${error instanceof Error ? error.message : String(error)}`, skills: [], commands: [], answer: "" }),
			);
			console.log(`${result.pass ? "PASS" : "FAIL"} ${result.id}#${result.run} loaded [${result.skills.join(", ")}]${result.why ? ` ${result.why}` : ""}`);
			results.push(result);
		}
	};
	await Promise.all(Array.from({ length: Math.min(options.jobs, jobs.length) }, worker));
	writeFileSync(join(options.out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
	summary(results, options);
	return results.every((r) => r.pass) ? 0 : 1;
}

process.exitCode = await main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	return 2;
});
