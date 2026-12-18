#!/usr/bin/env bun
// Measures estimateTokens against Anthropic's token-counting endpoint on the calibration corpus.
// See README.md in this folder for when and how to run it.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { estimateTokens, TOKEN_FEATURES, tokenFeatures } from "../../../lib/tokens.ts";
import { buildCorpus, hash32, type Sample } from "./corpus.ts";

export const MODELS = ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-4-5"];

const USAGE = `Usage: bun tests/lib/tokens-calibration/calibrate.ts COMMAND [options]

Commands:
  count     Build the corpus, save a snapshot of it, and count every sample on each model.
            Needs --key-file or ANTHROPIC_API_KEY. Counts are cached, so a rerun only asks for new text.
  report    Compare models and print estimate / exact by kind for the held-out set (or --set).
  fit       Fit TOKEN_WEIGHTS on the fitting set and print them.
  fixture   Write fixture.json: one short sample per kind with the exact count.

Options:
  --key-file PATH   File holding the API key (count only).
  --models A,B      Models to count or compare (default: ${MODELS.join(",")}).
  --set held|fit|all  Samples to report on (default held).
  --cache DIR       Where the snapshot and counts live (default $XDG_CACHE_HOME/agent-skills/tokens-calibration).
  --rebuild         Build the corpus again instead of reading the snapshot.
  --verbose         Also print every sample outside 10%.`;

/** The model the estimate is calibrated for; models that agree with it exactly share the calibration. */
export const REFERENCE = "claude-opus-5-5";

const args = process.argv.slice(2);
const option = (name: string) => {
	const at = args.indexOf(name);
	return at >= 0 ? args[at + 1] : undefined;
};
const cacheDir = option("--cache") ?? join(process.env["XDG_CACHE_HOME"] || join(homedir(), ".cache"), "agent-skills", "tokens-calibration");
const snapshotPath = join(cacheDir, "corpus.json");
const countsPath = join(cacheDir, "counts.json");

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

export function loadCorpus(rebuild: boolean): Sample[] {
	if (!rebuild && existsSync(snapshotPath)) return JSON.parse(readFileSync(snapshotPath, "utf8")) as Sample[];
	const { samples, skipped } = buildCorpus();
	if (skipped.length) process.stderr.write(`skipped ${skipped.length} sources that were missing or empty:\n  ${skipped.join("\n  ")}\n`);
	mkdirSync(cacheDir, { recursive: true });
	writeFileSync(snapshotPath, JSON.stringify(samples));
	return samples;
}

/**
 * The fixed split, recorded in split.json before the weights were fitted: within each kind, samples were
 * sorted by a hash of their id and every third held out. A sample not recorded there, because a source or
 * the repository changed, is held out when the hash of its kind and id leaves 1 modulo 3.
 */
const SPLIT = JSON.parse(readFileSync(join(import.meta.dir, "split.json"), "utf8")) as { held: string[]; fit: string[] };
const HELD = new Set(SPLIT.held);
const FIT = new Set(SPLIT.fit);
export function isHeldOut(sample: Sample): boolean {
	const key = `${sample.kind}|${sample.id}`;
	return HELD.has(key) || (!FIT.has(key) && hash32(key) % 3 === 1);
}

type Counts = Record<string, number | string>;
const loadCounts = (): Counts => (existsSync(countsPath) ? (JSON.parse(readFileSync(countsPath, "utf8")) as Counts) : {});

async function count(corpus: Sample[], models: string[]): Promise<void> {
	const keyFile = option("--key-file");
	const key = keyFile ? readFileSync(keyFile, "utf8").trim() : process.env["ANTHROPIC_API_KEY"];
	if (!key) throw new Error("count needs --key-file PATH or ANTHROPIC_API_KEY.");
	const headers = {
		"anthropic-version": "2023-06-01",
		"content-type": "application/json",
		...(key.startsWith("sk-ant-oat") ? { authorization: `Bearer ${key}` } : { "x-api-key": key }),
	};
	const counts = loadCounts();
	const save = () => writeFileSync(countsPath, JSON.stringify(counts));
	const raw = async (model: string, text: string): Promise<number | string> => {
		for (let attempt = 0; ; attempt++) {
			const response = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
				method: "POST",
				headers,
				body: JSON.stringify({ model, messages: [{ role: "user", content: text }] }),
			});
			const body = (await response.json().catch(() => ({}))) as { input_tokens?: number; error?: { message?: string } };
			if (response.ok && typeof body.input_tokens === "number") return body.input_tokens;
			if (response.status === 401 || response.status === 403) throw new Error(`the API refused the key (${response.status}); stopping.`);
			if ((response.status === 429 || response.status >= 500) && attempt < 8) {
				const wait = Number(response.headers.get("retry-after")) || 2 ** attempt;
				await Bun.sleep(wait * 1000);
				continue;
			}
			return `error ${response.status}: ${(body.error?.message ?? "no message").slice(0, 160)}`;
		}
	};
	for (const model of models) {
		const framing = await raw(model, ".");
		if (typeof framing !== "number") {
			console.log(`${model}: ${framing}`);
			for (const s of corpus) counts[`${model}\t${digest(s.text)}`] = framing;
			continue;
		}
		const queue = corpus.filter((s) => typeof counts[`${model}\t${digest(s.text)}`] !== "number");
		let done = 0;
		await Promise.all(
			Array.from({ length: 4 }, async () => {
				for (let s = queue.shift(); s; s = queue.shift()) {
					const n = await raw(model, s.text);
					counts[`${model}\t${digest(s.text)}`] = typeof n === "number" ? n - (framing - 1) : n;
					if (++done % 50 === 0) save();
				}
			}),
		);
		save();
		console.log(`${model}: counted ${done} new samples`);
	}
}

export type Row = { sample: Sample; estimate: number; exact: Record<string, number | string> };

export function rows(corpus: Sample[], models: string[], estimate: (text: string) => number = estimateTokens): Row[] {
	const counts = loadCounts();
	return corpus.map((sample) => ({
		sample,
		estimate: estimate(sample.text),
		exact: Object.fromEntries(models.map((m) => [m, counts[`${m}\t${digest(sample.text)}`] ?? "not counted"])),
	}));
}

const fmt = (n: number) => n.toFixed(2);

export function kindTable(data: { kind: string; estimate: number; exact: number }[]): string[] {
	const lines = ["kind\tsamples\test/exact\tmin\tmax"];
	const kinds = [...new Set(data.map((d) => d.kind))].sort();
	for (const kind of kinds) {
		const mine = data.filter((d) => d.kind === kind);
		const ratios = mine.map((d) => d.estimate / d.exact);
		const agg = mine.reduce((a, d) => a + d.estimate, 0) / mine.reduce((a, d) => a + d.exact, 0);
		lines.push(`${kind}\t${mine.length}\t${fmt(agg)}\t${fmt(Math.min(...ratios))}\t${fmt(Math.max(...ratios))}`);
	}
	return lines;
}

export function targets(data: { kind: string; estimate: number; exact: number }[]): string[] {
	const ratio = (d: { estimate: number; exact: number }) => d.estimate / d.exact;
	const kinds = [...new Set(data.map((d) => d.kind))].sort();
	const agg = kinds.map((k) => {
		const mine = data.filter((d) => d.kind === k);
		return { k, r: mine.reduce((a, d) => a + d.estimate, 0) / mine.reduce((a, d) => a + d.exact, 0) };
	});
	const low = agg.filter((a) => a.r < 0.92);
	const lowSamples = data.filter((d) => d.exact >= 200 && ratio(d) < 0.85);
	const outside = agg.filter((a) => a.r < 0.92 || a.r > 1.12);
	const within = (p: number) => data.filter((d) => Math.abs(ratio(d) - 1) <= p).length / data.length;
	const list = (xs: { k: string; r: number }[]) => xs.map((a) => `${a.k} ${fmt(a.r)}`).join(", ");
	return [
		`(a) kinds below 0.92: ${low.length ? list(low) : "none"}; samples of 200+ tokens below 0.85: ${lowSamples.length ? lowSamples.map((d) => `${d.kind} ${fmt(ratio(d))}`).join(", ") : "none"} -> ${low.length || lowSamples.length ? "MISSED" : "met"}`,
		`(b) kinds outside 0.92-1.12: ${outside.length ? list(outside) : "none"} -> ${outside.length ? "MISSED" : "met"}`,
		`(c) within 10%: ${(within(0.1) * 100).toFixed(1)}% (target 85%), within 20%: ${(within(0.2) * 100).toFixed(1)}% (target 97%) -> ${within(0.1) >= 0.85 && within(0.2) >= 0.97 ? "met" : "MISSED"}`,
	];
}

function report(corpus: Sample[], models: string[]): void {
	const all = rows(corpus, models);
	const reference = models.includes(REFERENCE) ? REFERENCE : (models[0] as string);
	console.log("== models compared with", reference);
	for (const model of models) {
		if (model === reference) continue;
		const both = all.filter((r) => typeof r.exact[model] === "number" && typeof r.exact[reference] === "number");
		const errors = all.filter((r) => typeof r.exact[model] === "string");
		if (!both.length) {
			console.log(`${model}: ${errors[0]?.exact[model] ?? "no counts"}`);
			continue;
		}
		const same = both.filter((r) => r.exact[model] === r.exact[reference]).length;
		console.log(`${model}: identical on ${same}/${both.length}${errors.length ? `, ${errors.length} errors` : ""}`);
		if (same < both.length)
			for (const line of kindTable(both.map((r) => ({ kind: r.sample.kind, estimate: r.exact[model] as number, exact: r.exact[reference] as number }))))
				console.log(`  ${line.replace("est/exact", `${model}/${reference}`)}`);
	}
	const set = option("--set") ?? "held";
	const chosen = all.filter((r) => typeof r.exact[reference] === "number" && (set === "all" || isHeldOut(r.sample) === (set === "held")));
	const data = chosen.map((r) => ({ kind: r.sample.kind, estimate: r.estimate, exact: r.exact[reference] as number, id: r.sample.id }));
	console.log(`\n== estimate / exact (${reference}), ${set} set, ${data.length} samples`);
	for (const line of kindTable(data)) console.log(line);
	for (const line of targets(data)) console.log(line);
	if (args.includes("--verbose"))
		for (const d of data.filter((d) => Math.abs(d.estimate / d.exact - 1) > 0.1).sort((a, b) => a.estimate / a.exact - b.estimate / b.exact))
			console.log(`  ${fmt(d.estimate / d.exact)}\t${d.exact}\t${d.kind}\t${d.id}`);
}

/**
 * Fits TOKEN_WEIGHTS on the fitting set only: non-negative least squares on relative error, each kind
 * weighted equally, and an under-count weighted twice an over-count of the same size, because under-counting
 * breaks budgets. Samples under 30 tokens are left out; their rounding noise is larger than the signal.
 */
function fit(corpus: Sample[]): void {
	const UNDER = 2;
	const data = rows(corpus, [REFERENCE])
		.filter((r) => !isHeldOut(r.sample) && typeof r.exact[REFERENCE] === "number" && (r.exact[REFERENCE] as number) >= 30)
		.map((r) => ({ kind: r.sample.kind, y: r.exact[REFERENCE] as number, x: tokenFeatures(r.sample.text) }));
	const perKind = new Map<string, number>();
	for (const d of data) perKind.set(d.kind, (perKind.get(d.kind) ?? 0) + 1);
	const n = TOKEN_FEATURES.length;
	const w = new Array<number>(n).fill(1);
	let sampleWeight = data.map((d) => 1 / (perKind.get(d.kind) as number) / d.y ** 2);
	for (let round = 0; round < 10; round++) {
		const a = Array.from({ length: n }, () => new Array<number>(n).fill(0));
		const b = new Array<number>(n).fill(0);
		data.forEach((d, r) => {
			const sw = sampleWeight[r] as number;
			for (let i = 0; i < n; i++) {
				const xi = d.x[i] as number;
				if (!xi) continue;
				b[i] = (b[i] as number) + sw * xi * d.y;
				const row = a[i] as number[];
				for (let j = 0; j < n; j++) row[j] = (row[j] as number) + sw * xi * (d.x[j] as number);
			}
		});
		// Coordinate descent keeps every weight at zero or above.
		for (let sweep = 0; sweep < 50_000; sweep++) {
			let change = 0;
			for (let i = 0; i < n; i++) {
				const row = a[i] as number[];
				if (!row[i]) continue;
				let s = b[i] as number;
				for (let j = 0; j < n; j++) if (j !== i) s -= (row[j] as number) * (w[j] as number);
				const next = Math.max(0, s / (row[i] as number));
				change += Math.abs(next - (w[i] as number));
				w[i] = next;
			}
			if (change < 1e-12) break;
		}
		sampleWeight = data.map((d) => {
			const predicted = d.x.reduce((sum, x, i) => sum + x * (w[i] as number), 0);
			return ((predicted < d.y ? UNDER : 1) / (perKind.get(d.kind) as number)) / d.y ** 2;
		});
	}
	console.log(`Fitted on ${data.length} samples. Paste into TOKEN_WEIGHTS in lib/tokens.ts:`);
	for (const [i, name] of TOKEN_FEATURES.entries()) console.log(`\t${name}: ${(w[i] as number).toFixed(2)},`);
}

function fixture(corpus: Sample[]): void {
	const all = rows(corpus, [REFERENCE]);
	const out: { kind: string; id: string; tokens: number; text: string }[] = [];
	for (const kind of [...new Set(corpus.map((s) => s.kind))].sort()) {
		const mine = all
			.filter((r) => r.sample.kind === kind && typeof r.exact[REFERENCE] === "number" && (r.exact[REFERENCE] as number) >= 40 && r.sample.text.length <= 2_000)
			.sort((a, b) => hash32(a.sample.id) - hash32(b.sample.id));
		const pickOne = mine[0];
		if (pickOne) out.push({ kind, id: pickOne.sample.id, tokens: pickOne.exact[REFERENCE] as number, text: pickOne.sample.text });
	}
	const path = join(import.meta.dir, "fixture.json");
	writeFileSync(path, `${JSON.stringify({ model: REFERENCE, samples: out }, null, "\t")}\n`);
	console.log(`wrote ${out.length} samples, ${Buffer.byteLength(readFileSync(path))} bytes, to ${path}`);
}

if (import.meta.main) {
	const command = args[0];
	const models = option("--models")?.split(",") ?? MODELS;
	try {
		if (!command || command === "--help" || command === "-h") console.log(USAGE);
		else if (command === "count") await count(loadCorpus(args.includes("--rebuild")), models);
		else if (command === "report") report(loadCorpus(args.includes("--rebuild")), models);
		else if (command === "fit") fit(loadCorpus(false));
		else if (command === "fixture") fixture(loadCorpus(false));
		else throw new Error(`unknown command ${command}. Run with --help for usage.`);
	} catch (error) {
		process.stderr.write(`calibrate: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 2;
	}
}
