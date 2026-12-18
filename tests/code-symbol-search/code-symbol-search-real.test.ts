import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

// Runs the CLI against this repository's own sources, so expectations follow real files rather than fixtures.
const workspace = resolve(import.meta.dir, "../..");
const skill = resolve(workspace, "skills/code-symbol-search");
const script = resolve(skill, "scripts/code-symbol-search.ts");

function search(...args: string[]): string {
  const result = Bun.spawnSync([process.execPath, script, ...args], { cwd: workspace, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString() || result.stdout.toString());
  return result.stdout.toString();
}

describe("code-symbol-search on this repository", () => {
  test("outlines a file with its language header, folded type members and line ranges", () => {
    const output = search("skills/binary-peek/scripts/lib/formats.ts", "-o", "4000");
    expect(output.split("\n")[0]).toMatch(/^typescript \d+L$/);
    expect(output).toMatch(/^type CoffSection \{name,virtualAddress,virtualSize,rawOffset,rawSize\} :\d+$/m);
    expect(output).toMatch(/^fn detectFormat :\d+-\d+$/m);
    expect(search("skills/binary-peek/scripts/lib/read.ts")).toMatch(/^type Model \{head,sections,segments,symbols,imports,exports,incomplete\} :\d+-\d+$/m);
  });

  test("focuses one declaration by name or by an enclosed line", () => {
    const symbol = search("skills/binary-peek/scripts/lib/formats.ts", "-s", "detectFormat");
    expect(symbol).toMatch(/^fn detectFormat :(\d+)-\d+\n$/);
    const start = Number(/:(\d+)-/.exec(symbol)?.[1]);
    expect(search("skills/binary-peek/scripts/lib/formats.ts", "-l", String(start + 1))).toBe(symbol);
  });

  test("ranks implementation files first in a folder scan and lists config files by path", () => {
    const output = search("skills/code-symbol-search", "-o", "40000");
    expect(output.split("\n")[0]).toMatch(/^\d+ files$/);
    expect(output).toMatch(/^agents\/openai\.yaml$/m);
    expect(output.indexOf("scripts/lib/")).toBeLessThan(output.indexOf("agents/openai.yaml"));
    expect(output.match(/\[more\]/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  test.skipIf(!Bun.which("rg"))("finds the owners of a regex across a folder", () => {
    const output = search("skills/code-symbol-search", "-m", "pathScore");
    expect(output).toMatch(/^scripts\/lib\/outline\.ts\n fn pathScore :\d+-\d+$/m);
  });
});
