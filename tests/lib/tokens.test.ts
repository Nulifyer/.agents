import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { estimateTokens, tokenCounter } from "../../lib/tokens.ts";

const script = resolve("lib/tokens.ts");

describe("estimateTokens", () => {
	test("is zero for empty text and grows with length", () => {
		expect(estimateTokens("")).toBe(0);
		expect(estimateTokens("word ".repeat(200))).toBeGreaterThan(estimateTokens("word ".repeat(100)));
	});

	test("stays near 3 bytes per token on English Markdown", () => {
		const prose = "## Setup\n\nRun the installer, then check the version it prints. Each step lists what it changes.\n".repeat(40);
		const ratio = estimateTokens(prose) / (Buffer.byteLength(prose) / 3);
		expect(ratio).toBeGreaterThan(0.75);
		expect(ratio).toBeLessThan(1.3);
	});
});

describe("tokenCounter", () => {
	test("estimates without credentials", async () => {
		const saved = { key: process.env["ANTHROPIC_API_KEY"], token: process.env["ANTHROPIC_AUTH_TOKEN"] };
		process.env["ANTHROPIC_API_KEY"] = "";
		process.env["ANTHROPIC_AUTH_TOKEN"] = "";
		try {
			const counter = await tokenCounter();
			expect(counter.exact).toBe(false);
			expect(await counter.count("hello world")).toBe(estimateTokens("hello world"));
		} finally {
			process.env["ANTHROPIC_API_KEY"] = saved.key;
			process.env["ANTHROPIC_AUTH_TOKEN"] = saved.token;
		}
	});
});

describe("tokens CLI", () => {
	test("counts stdin and marks the estimate", () => {
		const result = Bun.spawnSync(["bun", script], { stdin: Buffer.from("one two three\n") });
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toMatch(/^~\d+\t-\n$/);
	});

	test("rejects an unknown option with a next step", () => {
		const result = Bun.spawnSync(["bun", script, "--nope"]);
		expect(result.exitCode).toBe(2);
		expect(result.stderr.toString()).toContain("Run with --help");
	});

	test("names the path and the problem for a missing file or a folder", () => {
		const missing = Bun.spawnSync(["bun", script, "no-such-file.md"]);
		expect(missing.exitCode).toBe(2);
		expect(missing.stderr.toString()).toEndWith("tokens: no-such-file.md: no such file. Check the path\n");
		const folder = Bun.spawnSync(["bun", script, "lib"]);
		expect(folder.exitCode).toBe(2);
		expect(folder.stderr.toString()).toEndWith("tokens: lib: is a folder. Pass its files instead, such as lib/*.md\n");
	});
});
