#!/usr/bin/env bun
// Token counting shared by every skill. Use estimateTokens to bound output that goes back to an agent,
// and tokenCounter where an exact count is worth an API call, such as measuring a skill's size.

import { readFile } from "node:fs/promises";

export const DEFAULT_MODEL = "claude-opus-5-5";

const USAGE = `Usage: bun lib/tokens.ts [FILE...] [options]

Prints the tokens in each FILE, or in stdin when no FILE is given, and the total.

Options:
  --exact           Count with Anthropic's token-counting endpoint instead of estimating.
  --model ID        Model whose tokenizer --exact uses (default ${DEFAULT_MODEL}).
  --key-file PATH   Read the API key from PATH instead of ANTHROPIC_API_KEY.

The endpoint runs no model and is free, though the account needs a positive
credit balance. Credentials come from --key-file, ANTHROPIC_API_KEY or
ANTHROPIC_AUTH_TOKEN. Without them --exact falls back to the estimate, and
every estimated number is marked with "~".`;

const count = (s: string, re: RegExp) => s.match(re)?.length ?? 0;

/**
 * Estimates Claude tokens from character classes, with no network. Fitted against the count_tokens API
 * for Claude Opus 5.5 on Markdown converted from documents: within 1% on long text, up to 30% high on
 * short tables. Code, hex and other dense text have not been fitted; measure before relying on it there.
 */
export function estimateTokens(text: string): number {
	let words = 0;
	for (const word of text.match(/[A-Za-z]+/g) ?? []) words += Math.ceil(word.length / 6);
	return Math.ceil(
		words * 1.17 +
			count(text, /\d/g) * 1.03 +
			count(text, /[!-/:-@[-`{-~]/g) * 1.48 +
			count(text, /[\t\n]/g) * 2.04 +
			count(text, /[^\p{ASCII}]/gu) * 1.54,
	);
}

export type TokenCounter = { exact: boolean; count(text: string): Promise<number> };

export type CounterOptions = { exact?: boolean; model?: string; keyFile?: string; name?: string };

const estimator: TokenCounter = { exact: false, count: async (text) => estimateTokens(text) };

/**
 * Returns an exact counter when exact is set and credentials exist, and the estimator otherwise.
 * name prefixes the stderr notice and error messages, so they say which command printed them.
 */
export async function tokenCounter(options: CounterOptions = {}): Promise<TokenCounter> {
	if (!options.exact) return estimator;
	const name = options.name ?? "tokens";
	let key = options.keyFile ? (await readFile(options.keyFile, "utf8")).trim() : process.env["ANTHROPIC_API_KEY"];
	let bearer = key?.startsWith("sk-ant-oat") ?? false;
	if (!key && process.env["ANTHROPIC_AUTH_TOKEN"]) {
		key = process.env["ANTHROPIC_AUTH_TOKEN"];
		bearer = true;
	}
	if (!key) {
		process.stderr.write(`${name}: no API key; estimating. Set ANTHROPIC_API_KEY or pass --key-file for exact counts.\n`);
		return estimator;
	}
	const headers: Record<string, string> = {
		"anthropic-version": "2023-06-01",
		"content-type": "application/json",
		...(bearer ? { authorization: `Bearer ${key}` } : { "x-api-key": key }),
	};
	const model = options.model ?? DEFAULT_MODEL;
	const raw = async (text: string): Promise<number> => {
		const response = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
			method: "POST",
			headers,
			body: JSON.stringify({ model, messages: [{ role: "user", content: text }] }),
		});
		const body = (await response.json().catch(() => ({}))) as { input_tokens?: number; error?: { message?: string } };
		if (!response.ok || typeof body.input_tokens !== "number")
			throw new Error(
				`${name}: token counting failed (${response.status}): ${body.error?.message ?? "no message"}. Check the key and credit balance, or count without --exact.`,
			);
		return body.input_tokens;
	};
	// Subtract the message framing so each number is the text alone.
	const framing = (await raw(".")) - 1;
	return { exact: true, count: async (text) => (text ? (await raw(text)) - framing : 0) };
}

async function readInput(file: string): Promise<string> {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		const problem =
			code === "ENOENT"
				? "no such file. Check the path"
				: code === "EISDIR"
					? `is a folder. Pass its files instead, such as ${file.replace(/\/+$/, "")}/*.md`
					: code === "EACCES" || code === "EPERM"
						? "permission denied"
						: error instanceof Error
							? error.message
							: String(error);
		throw new Error(`tokens: ${file}: ${problem}`);
	}
}

async function main(args: string[]): Promise<void> {
	const options: CounterOptions = {};
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		const value = () => {
			const next = args[++i];
			if (next === undefined) throw new Error(`tokens: ${arg} needs a value. Run with --help for usage.`);
			return next;
		};
		if (arg === "--help" || arg === "-h") {
			console.log(USAGE);
			return;
		}
		if (arg === "--exact") options.exact = true;
		else if (arg === "--model") options.model = value();
		else if (arg === "--key-file") options.keyFile = value();
		else if (arg.startsWith("-") && arg !== "-") throw new Error(`tokens: unknown option ${arg}. Run with --help for usage.`);
		else files.push(arg);
	}
	const counter = await tokenCounter(options);
	const inputs = files.length
		? await Promise.all(files.map(async (file) => ({ file, text: file === "-" ? await Bun.stdin.text() : await readInput(file) })))
		: [{ file: "-", text: await Bun.stdin.text() }];
	const show = (n: number) => `${counter.exact ? "" : "~"}${n.toLocaleString("en-US")}`;
	let total = 0;
	for (const { file, text } of inputs) {
		const n = await counter.count(text);
		total += n;
		console.log(`${show(n)}\t${file}`);
	}
	if (inputs.length > 1) console.log(`${show(total)}\ttotal`);
}

if (import.meta.main) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 2;
	}
}
