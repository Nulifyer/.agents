import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { estimateTokens } from "../../lib/tokens.ts";
import { DEFAULT_OUTPUT_TOKENS } from "../../skills/reverse-engineering/scripts/lib/bound.ts";

// A stand-in Ghidra launcher copies a prepared export into the bundle, so the real decompile, index and
// query code runs on known content without Ghidra.
const script = resolve("skills/reverse-engineering/scripts/reverse.ts");
// The stand-in launcher is a shell script, and the Ghidra runner refuses Windows hosts.
const posixHost = process.platform !== "win32";
let root: string;
let bundle: string;

const BIG_LINES = Array.from({ length: 400 }, (_, i) => `  value_${i} = compute(${i}) + offset_${i % 7};`);
const OVERSIZED = `oversized ${"lorem ipsum dolor ".repeat(400)}`;
const hex = (value: number) => value.toString(16).padStart(8, "0");

function cli(args: string[]) {
  const result = Bun.spawnSync(["bun", script, ...args], { timeout: 60_000 });
  return { code: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString() };
}

function jsonLines(rows: object[]) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

beforeAll(() => {
  if (!posixHost) return;
  root = mkdtempSync(join(tmpdir(), "re-bound-"));
  const stage = join(root, "stage");
  mkdirSync(stage);
  const fn = (entry: string, name: string, code: string, assembly: string) => ({
    entry, rva: `0x${Number.parseInt(entry, 16).toString(16)}`, name, signature: `int ${name}(void)`, symbol_source: "ANALYSIS",
    signature_source: "ANALYSIS", external: false, thunk: false, body_bytes: 16, status: "decompiled", error: "", code, assembly,
  });
  const functions = [fn(hex(0x1000), "big", `int big(void) {\n${BIG_LINES.join("\n")}\n}\n`, BIG_LINES.map((_, i) => `${hex(0x1000 + i * 4)}  MOV EAX,0x${i.toString(16)}`).join("\n") + "\n")];
  const references: object[] = [];
  for (let i = 0; i < 200; i++) {
    const entry = hex(0x2000 + i * 16);
    functions.push(fn(entry, `fn_${String(i).padStart(3, "0")}`, `int fn_${i}(void) { return lookup(${i}); }\n`, `${entry}  RET\n`));
    references.push({ caller: hex(0x1000), site: hex(0x1100 + i * 4), target: entry, callee: entry, target_name: `fn_${i}`, kind: "UNCONDITIONAL_CALL", is_call: true });
    references.push({ caller: entry, site: hex(0x2004 + i * 16), target: hex(0x9000), callee: null, target_name: "shared_state", kind: "READ", is_call: false });
  }
  const strings = Array.from({ length: 150 }, (_, i) => ({ address: hex(0x8000 + i * 32), value: `message number ${i}` }));
  strings.push({ address: hex(0x7000), value: OVERSIZED });
  writeFileSync(join(stage, "functions.jsonl"), jsonLines(functions));
  writeFileSync(join(stage, "references.jsonl"), jsonLines(references));
  writeFileSync(join(stage, "strings.jsonl"), jsonLines(strings));
  writeFileSync(join(stage, "summary.json"), JSON.stringify({ program: "artifact.bin", language: "test", compiler: "test", image_base: "00000000", analysis_timed_out: false, internal_functions: 201, decompiled: 201, failed: 0, not_selected: 0, export_completed: true }));
  const fake = join(root, "fake-ghidra");
  mkdirSync(join(fake, "support"), { recursive: true });
  mkdirSync(join(fake, "Ghidra"));
  writeFileSync(join(fake, "Ghidra/application.properties"), "application.version=fake-test\n");
  const launcher = join(fake, "support/analyzeHeadless");
  writeFileSync(launcher, `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = REExport.java ]; then cp '${stage}'/* "$2"/; exit 0; fi\n  shift\ndone\nexit 1\n`);
  chmodSync(launcher, 0o755);
  const artifact = join(root, "artifact.bin");
  writeFileSync(artifact, "not executed");
  const result = cli(["decompile", artifact, "--ghidra", fake, "--out", join(root, "out")]);
  if (result.code !== 0) throw new Error(result.err);
  bundle = JSON.parse(result.out).bundle;
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

type Page = { next?: string; more?: boolean; truncated?: boolean; text_truncated?: boolean; text?: string; total_lines?: number; rows?: object[]; edges?: object[] };

/** Runs a query at a budget and follows each next marker to the end, checking every page against the budget. */
function walk(args: string[], budget: number): Page[] {
  const pages: Page[] = [];
  let selector: string[] = [];
  for (;;) {
    const result = cli([...args, "-o", String(budget), ...selector]);
    expect(result.code).toBe(0);
    expect(estimateTokens(result.out)).toBeLessThanOrEqual(budget);
    const page = JSON.parse(result.out) as Page;
    pages.push(page);
    if (page.next === undefined) return pages;
    // The marker is the last key, so it ends the output.
    expect(result.out.endsWith(`"next":${JSON.stringify(page.next)}}`)).toBe(true);
    expect(page.next).not.toContain(" -o ");
    selector = page.next.split(" ");
  }
}

describe.skipIf(!posixHost)("reverse-engineering output budget", () => {
  test("search pages stay within the budget and their markers reach every row", () => {
    for (const [text, kind] of [["fn_", "function"], ["lookup(", "code"], ["message number", "string"]] as const) {
      const whole = JSON.parse(cli(["search", bundle, text, "--kind", kind, "-o", "10000000"]).out);
      expect(whole.more).toBe(false);
      expect(whole.next).toBeUndefined();
      const pages = walk(["search", bundle, text, "--kind", kind], 600);
      expect(pages.length).toBeGreaterThan(2);
      expect(pages.slice(0, -1).every((page) => page.more === true)).toBe(true);
      expect(pages.flatMap((page) => page.rows as object[])).toEqual(whole.rows);
    }
  });

  test("the default budget bounds a search that the old row count did not", () => {
    const result = cli(["search", bundle, "fn_"]);
    expect(estimateTokens(result.out)).toBeLessThanOrEqual(DEFAULT_OUTPUT_TOKENS);
    const page = JSON.parse(result.out);
    expect(page.rows.length).toBeGreaterThan(20);
    expect(page.rows.length + (page.more ? 1 : 0)).toBeLessThanOrEqual(200);
  });

  test("show pages whole lines and the line markers rebuild the full text", () => {
    for (const representation of ["code", "assembly"]) {
      const whole = JSON.parse(cli(["show", bundle, "big", "--representation", representation, "-o", "10000000"]).out);
      expect(whole.text_truncated).toBeUndefined();
      const pages = walk(["show", bundle, "big", "--representation", representation], 800);
      expect(pages.length).toBeGreaterThan(2);
      expect(pages.slice(0, -1).every((page) => page.text_truncated === true && page.more === true)).toBe(true);
      expect(pages.map((page) => page.text).join("\n")).toBe(whole.text);
      expect(pages[0]?.total_lines).toBe(whole.total_lines);
    }
    const defaulted = cli(["show", bundle, "big"]);
    expect(estimateTokens(defaulted.out)).toBeLessThanOrEqual(DEFAULT_OUTPUT_TOKENS);
    const first = JSON.parse(defaulted.out);
    const full = JSON.parse(cli(["show", bundle, "big", "-o", "10000000"]).out).text as string;
    expect(full.startsWith(`${first.text}\n`)).toBe(true);
    expect(first.next).toMatch(/^--line \d+$/);
  });

  test("--lines still chooses the window and the marker points past it", () => {
    const page = JSON.parse(cli(["show", bundle, "big", "--line", "10", "--lines", "5"]).out);
    expect(page.text.split("\n")).toEqual(BIG_LINES.slice(8, 13));
    expect(page.text_truncated).toBeUndefined();
    expect(page.more).toBe(true);
    expect(page.next).toBe("--line 15");
  });

  test("graph and refs pages stay within the budget and their markers reach every edge and row", () => {
    const edges = JSON.parse(cli(["graph", bundle, "big", "-o", "10000000"]).out);
    expect(edges.edges).toHaveLength(200);
    expect(edges.truncated).toBe(false);
    const graphPages = walk(["graph", bundle, "big"], 900);
    expect(graphPages.flatMap((page) => page.edges as object[])).toEqual(edges.edges);
    expect(graphPages.slice(0, -1).every((page) => page.truncated === true)).toBe(true);
    const callers = JSON.parse(cli(["graph", bundle, "fn_007", "--direction", "callers"]).out);
    expect(callers.edges.map((edge: { caller_name: string }) => edge.caller_name)).toEqual(["big"]);
    const refs = JSON.parse(cli(["refs", bundle, "00009000", "-o", "10000000"]).out);
    expect(refs.total_matches).toBe(200);
    expect(walk(["refs", bundle, "00009000"], 700).flatMap((page) => page.rows as object[])).toEqual(refs.rows);
  });

  test("--limit and --offset select a window of the walk", () => {
    const all = JSON.parse(cli(["graph", bundle, "big", "-o", "10000000"]).out).edges;
    const first = JSON.parse(cli(["graph", bundle, "big", "--limit", "5"]).out);
    expect(first.edges).toEqual(all.slice(0, 5));
    expect(first.truncated).toBe(true);
    expect(first.next).toBe("--offset 5");
    expect(JSON.parse(cli(["graph", bundle, "big", "--limit", "5", "--offset", "5"]).out).edges).toEqual(all.slice(5, 10));
    const last = JSON.parse(cli(["graph", bundle, "big", "--offset", "195"]).out);
    expect(last.edges).toEqual(all.slice(195));
    expect(last.truncated).toBe(false);
    expect(JSON.parse(cli(["refs", bundle, "00009000", "--limit", "3", "--offset", "10"]).out).rows).toHaveLength(3);
  });

  test("an item larger than the budget is never cut and the marker names the budget that fits it", () => {
    const small = cli(["search", bundle, "oversized", "--kind", "string", "-o", "400"]);
    expect(small.code).toBe(0);
    expect(estimateTokens(small.out)).toBeLessThanOrEqual(400);
    const page = JSON.parse(small.out);
    expect(page.rows).toEqual([]);
    expect(page.more).toBe(true);
    const needed = /^--offset 0 -o (\d+)$/.exec(page.next)?.[1];
    expect(needed).toBeDefined();
    const fitted = cli(["search", bundle, "oversized", "--kind", "string", "-o", needed!]);
    expect(estimateTokens(fitted.out)).toBeLessThanOrEqual(Number(needed));
    expect(JSON.parse(fitted.out).rows).toEqual([{ address: hex(0x7000), value: OVERSIZED }]);
    expect(JSON.parse(fitted.out).next).toBeUndefined();
  });

  test("a budget below the fixed fields fails with the budget to use", () => {
    const result = cli(["show", bundle, "big", "-o", "20"]);
    expect(result.code).toBe(2);
    const needed = /use -o (\d+)/.exec(JSON.parse(result.err).error)?.[1];
    expect(needed).toBeDefined();
    const retry = cli(["show", bundle, "big", "-o", needed!]);
    expect(retry.code).toBe(0);
    expect(estimateTokens(retry.out)).toBeLessThanOrEqual(Number(needed));
  });
});
