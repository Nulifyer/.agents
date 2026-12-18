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

/**
 * The estimate's features, in the order of tokenFeatures' counts, and the tokens each one costs.
 * Each character is charged by its class and the class of the character before it.
 * `bun tests/lib/tokens-calibration/calibrate.ts fit` refits the weights.
 */
export const TOKEN_WEIGHTS = {
	word: 1.32, // a letter that starts a run of ASCII letters
	hump: 1.78, // an upper-case letter after a lower-case one, as in camelCase
	upper: 0.57, // every upper-case letter
	long: 0.37, // every letter after the sixth in a run or a camelCase part
	digits: 1.35, // each group of up to three digits
	spaceDigit: 0.36, // a number after a space, which the space does not join
	punct: 1.26, // ASCII punctuation after anything but a digit or punctuation
	punctJoined: 0.41, // ASCII punctuation after a digit or punctuation, which it often joins, as in 1.5 or ://
	spaceRun: 0.46, // the second space of a run, and a space that starts a line, so indentation counts twice
	newline: 1.70, // a line break, or a run of them, after anything but punctuation
	newlineAfterPunct: 0.66, // a line break, or a run of them, after punctuation
	tab: 1.24, // a run of tabs
	latin: 3.41, // accented Latin letters (U+0080-U+024F, U+1E00-U+1EFF)
	greekArabic: 0.79, // Greek, Hebrew and Arabic letters
	cyrillic: 0.46, // Cyrillic letters
	kana: 0.73, // Japanese kana
	cjk: 1.21, // Chinese characters, Korean Hangul and full-width forms
	box: 1.35, // a box-drawing character unlike the one before
	boxRepeat: 0.38, // a box-drawing character repeating the one before, as in ────
	astral: 3.30, // a character outside the BMP, such as most emoji
	other: 2.42, // any other non-ASCII character, such as “ ” — • → or a variation selector
};

export const TOKEN_FEATURES = Object.keys(TOKEN_WEIGHTS) as (keyof typeof TOKEN_WEIGHTS)[];
const WEIGHTS = TOKEN_FEATURES.map((name) => TOKEN_WEIGHTS[name]);
// Indexes into the counts, in TOKEN_WEIGHTS order.
const [WORD, HUMP, UPPER, LONG, DIGITS, SPACE_DIGIT, PUNCT, PUNCT_JOINED, SPACE_RUN, NEWLINE, NEWLINE_AFTER_PUNCT, TAB] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const [LATIN, GREEK_ARABIC, CYRILLIC, KANA, CJK, BOX, BOX_REPEAT, ASTRAL, OTHER] = [12, 13, 14, 15, 16, 17, 18, 19, 20];
// Classes of the current and the previous character. START is the start of the text: a line start, except that
// a line break there costs the most a line break can. So text cut into pieces at line breaks never estimates
// lower than the pieces summed, which budget loops that add up lines rely on.
const [START, LOWER, UPPER_CASE, DIGIT, SPACE, LINE, TABS, PUNCTUATION, NON_ASCII] = [0, 1, 2, 3, 4, 5, 6, 7, 8];

function nonAsciiFeature(c: number, previous: number): number {
	if (c < 0x250 || (c >= 0x1e00 && c < 0x1f00)) return LATIN;
	if ((c >= 0x370 && c < 0x400) || (c >= 0x590 && c < 0x900) || (c >= 0x1f00 && c < 0x2000)) return GREEK_ARABIC;
	if (c >= 0x400 && c < 0x530) return CYRILLIC;
	if (c >= 0x3040 && c < 0x3100) return KANA;
	if ((c >= 0x2e80 && c < 0xa000) || (c >= 0xac00 && c < 0xd7b0) || (c >= 0xf900 && c < 0xfb00) || (c >= 0xff00 && c < 0xfff0)) return CJK;
	if (c >= 0x2500 && c < 0x25a0) return c === previous ? BOX_REPEAT : BOX;
	if (c >= 0xd800 && c < 0xdc00) return ASTRAL;
	return OTHER;
}

/** Counts each of TOKEN_FEATURES in text, in one pass. */
export function tokenFeatures(text: string): number[] {
	const counts: number[] = WEIGHTS.map(() => 0);
	const add = (feature: number) => {
		counts[feature] = (counts[feature] as number) + 1;
	};
	let before = START;
	let previous = 10;
	let letters = 0;
	let digits = 0;
	let spaces = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		let now: number;
		if (c >= 97 && c <= 122) now = LOWER;
		else if (c >= 65 && c <= 90) now = UPPER_CASE;
		else if (c >= 48 && c <= 57) now = DIGIT;
		else if (c === 32) now = SPACE;
		else if (c === 10 || c === 13) now = LINE;
		else if (c === 9) now = TABS;
		else if (c < 128) now = PUNCTUATION;
		else if (c >= 0xdc00 && c < 0xe000) continue; // the second half of an astral character
		else now = NON_ASCII;
		if (now === LOWER || now === UPPER_CASE) {
			if (before !== LOWER && before !== UPPER_CASE) {
				add(WORD);
				letters = 0;
			} else if (now === UPPER_CASE && before === LOWER) {
				add(HUMP);
				letters = 0;
			}
			if (now === UPPER_CASE) add(UPPER);
			if (++letters > 6) add(LONG);
		} else if (now === DIGIT) {
			if (before !== DIGIT) {
				digits = 0;
				if (before === SPACE) add(SPACE_DIGIT);
			}
			if (digits++ % 3 === 0) add(DIGITS);
		} else if (now === PUNCTUATION) add(before === DIGIT || before === PUNCTUATION ? PUNCT_JOINED : PUNCT);
		else if (now === SPACE) {
			spaces = before === SPACE ? spaces + 1 : 1;
			if (spaces === 2 || (spaces === 1 && (before === LINE || before === TABS || before === START))) add(SPACE_RUN);
		} else if (now === LINE) {
			if (before !== LINE) add(before === PUNCTUATION ? NEWLINE_AFTER_PUNCT : NEWLINE);
		} else if (now === TABS) {
			if (before !== TABS) add(TAB);
		} else add(nonAsciiFeature(c, previous));
		before = now;
		previous = c;
	}
	return counts;
}

/**
 * Estimates Claude tokens from character classes, with no network: TOKEN_WEIGHTS times tokenFeatures, rounded up.
 * Measured against count_tokens on 666 samples of 47 kinds (tests/lib/tokens-calibration): Opus 5.5, Fable 5.2,
 * Sonnet 5.5 and Haiku 5.5 count alike and Opus 4.8 within 6%. On 225 held-out samples 87% fall within 10% and 98%
 * within 20%; kinds total 0.90 to 1.10 of exact, lowest on whitespace-heavy text (0.90, box tables to 0.83),
 * logs (0.91) and German (to 0.79).
 * Sonnet 4.6 and Haiku 4.5 count 0 to 36% fewer tokens by kind, so for them it runs high.
 */
export function estimateTokens(text: string): number {
	const counts = tokenFeatures(text);
	let tokens = 0;
	for (let i = 0; i < counts.length; i++) tokens += (counts[i] as number) * (WEIGHTS[i] as number);
	return Math.ceil(tokens);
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
