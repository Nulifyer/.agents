#!/usr/bin/env bun
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Every skill folder with scripts/check-setup.ts. Symlinked skills and skills/synced belong to other tools.
const skillsRoot = join(import.meta.dir, "skills");
const skills = readdirSync(skillsRoot, { withFileTypes: true })
	.filter((entry) => entry.isDirectory() && entry.name !== "synced" && existsSync(join(skillsRoot, entry.name, "scripts", "check-setup.ts")))
	.map((entry) => entry.name)
	.sort();

async function run(cmd: string[], cwd: string): Promise<number> {
	const child = Bun.spawn(cmd, { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	return child.exited;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(
			`Usage: bun setup.ts [--check] [${skills.join("|")} ...]\nInstalls the locked packages once at the repository root, then runs each skill's scripts/check-setup.ts. --check verifies without installing.`,
		);
		return;
	}
	const requested = args.filter((arg) => arg !== "--check");
	for (const name of requested) {
		if (!skills.includes(name)) throw new Error(`Unknown skill or option: ${name}`);
	}
	const selected = requested.length ? [...new Set(requested)] : skills;
	if (!args.includes("--check")) {
		const code = await run([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"], import.meta.dir);
		if (code !== 0) {
			process.exitCode = code;
			return;
		}
	}
	for (const name of selected) {
		const code = await run([process.execPath, "--no-install", "scripts/check-setup.ts"], join(skillsRoot, name));
		if (code !== 0) process.exitCode = code;
	}
}

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
