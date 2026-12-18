import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { estimateTokens, TOKEN_FEATURES, tokenCounter, tokenFeatures } from "../../lib/tokens.ts";
import fixture from "./tokens-calibration/fixture.json";

const script = resolve("lib/tokens.ts");

describe("estimateTokens", () => {
	test("is zero for empty text and grows with length", () => {
		expect(estimateTokens("")).toBe(0);
		expect(estimateTokens("word ".repeat(200))).toBeGreaterThan(estimateTokens("word ".repeat(100)));
	});

	// Exact counts recorded from the count_tokens endpoint; tests/lib/tokens-calibration/README.md says how.
	test("stays within the calibrated tolerance of the recorded exact counts", () => {
		const outside: string[] = [];
		let estimated = 0;
		let exact = 0;
		for (const sample of fixture.samples) {
			const estimate = estimateTokens(sample.text);
			const ratio = estimate / sample.tokens;
			if (ratio < 0.8 || ratio > 1.3) outside.push(`${sample.kind} ${sample.id}: ${estimate} for ${sample.tokens}`);
			estimated += estimate;
			exact += sample.tokens;
		}
		expect(fixture.samples.length).toBeGreaterThanOrEqual(40);
		expect(outside).toEqual([]);
		expect(estimated / exact).toBeGreaterThan(0.95);
		expect(estimated / exact).toBeLessThan(1.1);
	});

	test("never falls as a prefix grows, which budget searches rely on", () => {
		const text = fixture.samples.map((sample) => sample.text.slice(0, 300)).join("\n");
		let last = 0;
		for (let end = 1; end <= text.length; end++) {
			const estimate = estimateTokens(text.slice(0, end));
			if (estimate < last) throw new Error(`estimate fell from ${last} to ${estimate} at ${end}`);
			last = estimate;
		}
	});

	test("never exceeds the sum of its lines, which budget loops add up", () => {
		for (const sample of fixture.samples) {
			const lines = sample.text.split("\n");
			const leading = lines.reduce((sum, line, i) => sum + estimateTokens(i ? `\n${line}` : line), 0);
			const trailing = lines.reduce((sum, line, i) => sum + estimateTokens(i < lines.length - 1 ? `${line}\n` : line), 0);
			expect(estimateTokens(sample.text)).toBeLessThanOrEqual(Math.min(leading, trailing));
		}
	});

	test("counts each feature at its own index", () => {
		const examples: Record<(typeof TOKEN_FEATURES)[number], string> = {
			word: "a",
			hump: "aB",
			upper: "A",
			long: "abcdefg",
			digits: "1",
			spaceDigit: " 1",
			punct: "!",
			punctJoined: "!!",
			spaceRun: "a  ",
			newline: "a\n",
			newlineAfterPunct: ".\n",
			tab: "\t",
			latin: "é",
			greekArabic: "λ",
			cyrillic: "ж",
			kana: "あ",
			cjk: "字",
			box: "─",
			boxRepeat: "──",
			astral: "🚀",
			other: "→",
		};
		for (const [index, name] of TOKEN_FEATURES.entries()) expect([name, tokenFeatures(examples[name])[index]]).toEqual([name, 1]);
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
