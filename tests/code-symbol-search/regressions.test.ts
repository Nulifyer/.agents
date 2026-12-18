import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens } from "../../lib/tokens.ts";
import { main } from "../../skills/code-symbol-search/scripts/code-symbol-search.ts";
import { MAX_FILE_BYTES, shapeBytes } from "../../skills/code-symbol-search/scripts/lib/file.ts";
import { offsetMap, shapeSource } from "../../skills/code-symbol-search/scripts/lib/outline.ts";
import { shapeTarget } from "../../skills/code-symbol-search/scripts/lib/target.ts";

const roots: string[] = [];
const locked: string[] = [];
const isRoot = process.getuid?.() === 0;

afterEach(() => {
  for (const path of locked.splice(0)) chmodSync(path, 0o755);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function folder(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "code-symbol-search-regression-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe("match offsets are UTF-8 bytes on both sides", () => {
  test("owners stay right after multibyte comments", async () => {
    const dashes = Array.from({ length: 40 }, (_, index) => `// note ${index} — detail`).join("\n");
    const functions = Array.from({ length: 5 }, (_, index) => `function f${index}() { return needle${index}; }`).join("\n");
    const result = await shapeSource("dash.ts", `${dashes}\n${functions}\n`, { match: "needle[0-4]" });
    expect(result.text.split("\n").sort()).toEqual(["fn f0 :41", "fn f1 :42", "fn f2 :43", "fn f3 :44", "fn f4 :45"]);

    const cjk = `// ${"日本語のコメント".repeat(60)}\n${Array.from({ length: 10 }, (_, index) => `function f${index}() {\n  return "needle${index}";\n}`).join("\n")}\n`;
    const owned = await shapeSource("cjk.ts", cjk, { match: "needle" });
    expect(owned.text).not.toContain("file @");
    expect(owned.text).toContain("fn f9 :29-31 @30");
  });

  test("anonymous callback owners resolve after astral characters", async () => {
    const result = await shapeSource("emoji.ts", `// 😀😀😀😀\nitems.map(item => item.label === "needle");\n`, { match: "needle" });
    expect(result.text).toBe("fn items.map :2");
  });

  test("b ranges of a minified line are byte offsets", async () => {
    const source = `/* ${"é".repeat(300)} */function m1(){return 1}function m2(){return 2}`;
    const start = Buffer.byteLength(source.slice(0, source.indexOf("function m2")));
    const end = Buffer.byteLength(source.slice(0, source.indexOf("return 2}") + "return 2}".length));
    expect((await shapeSource("min.js", source, { symbol: "m2" })).text).toBe(`fn m2 b${start}-${end}`);
    expect((await shapeSource("min.js", source, { match: "m2" })).text).toBe(`fn m2 b${start}-${end} @b${start + 9}`);
  });

  test("the offset map converts both ways", () => {
    const map = offsetMap("aé😀b");
    expect([0, 1, 2, 4, 5].map(map.toByte)).toEqual([0, 1, 3, 7, 8]);
    expect([0, 1, 3, 7, 8].map(map.toUtf16)).toEqual([0, 1, 2, 4, 5]);
  });
});

describe("Go declarations", () => {
  const source = `package main

var ErrX = errors.New("x")

var (
\tx int
)

type (
\tFoo struct{ a int }
\tBar interface {
\t\tM()
\t}
)

type Solo struct{ b int }

func f() { var local = 1; _ = local }
`;

  test("a grouped type keeps its own range and only a single spec takes the keyword", async () => {
    expect((await shapeSource("g.go", source, { symbol: "Bar" })).text).toBe("type Bar :11-13\n fn M :12");
    expect((await shapeSource("g.go", source, { line: 10 })).text).toBe("@ Foo > a\nprop a :10");
    expect((await shapeSource("g.go", source, { symbol: "Solo" })).text).toBe("type Solo {b} :16");
  });

  test("package-level var specs are declarations and function locals are not", async () => {
    expect((await shapeSource("g.go", source, { symbol: "ErrX" })).text).toBe("var ErrX :3");
    expect((await shapeSource("g.go", source, { symbol: "x" })).text).toBe("var x :6");
    expect((await shapeSource("g.go", source, { symbol: "local" })).text).toBe("[no match]");
  });
});

describe("folder scans skip what they cannot read", () => {
  test("a file over the limit is counted, not fatal; a single file keeps its error", async () => {
    const root = folder({ "ok.ts": "export function ok() {}\n", "gen.ts": `// ${"x".repeat(MAX_FILE_BYTES)}\n` });
    const result = await shapeTarget(root, {});
    expect(result.text).toContain("fn ok :1");
    expect(result.text).toContain("[skipped 1 file over 2 MB (-m still searches them)]");
    await expect(shapeTarget(join(root, "gen.ts"), {})).rejects.toThrow("File exceeds the 2,097,152 byte limit");
  });

  test.skipIf(isRoot)("unreadable folders and files are counted in outline, -m and glob scans", async () => {
    const root = folder({
      "ok/a.ts": "export function ok() {}\n",
      "ok/u.ts": "export function hidden() {}\n",
      "locked/b.ts": "export function lockedAway() {}\n",
    });
    chmodSync(join(root, "locked"), 0o000);
    chmodSync(join(root, "ok/u.ts"), 0o000);
    locked.push(join(root, "locked"), join(root, "ok/u.ts"));
    const note = "[skipped 1 unreadable file, 1 unreadable folder]";
    for (const options of [{}, { match: "ok" }, { glob: "**/*.ts" }]) {
      const result = await shapeTarget(root, options);
      expect(result.text).toContain("fn ok :1");
      expect(result.text).toContain(note);
    }
  });
});

describe("[incomplete] after parse errors", () => {
  const source = "function a() {\n  return 1;\n}\nfunction b( {\n  needle();\n  if (\n}\nfunction c() {}\n";

  test("outline, -m, -s and -l all mark the result", async () => {
    for (const options of [{}, { match: "needle" }, { symbol: "a" }, { line: 2 }]) {
      expect((await shapeSource("err.js", source, options)).text).toEndWith("\n[incomplete]");
    }
    expect((await shapeSource("ok.js", "function a() {}\n", { symbol: "a" })).text).not.toContain("[incomplete]");
  });

  test("a folder scan marks the result once", async () => {
    const root = folder({ "err.js": source, "z.js": "function z() {}\n" });
    const outline = await shapeTarget(root, {});
    expect(outline.text.match(/\[incomplete\]/g)).toHaveLength(1);
    expect(outline.text).toEndWith("\n[incomplete]");
    expect((await shapeTarget(root, { match: "needle" })).text).toEndWith("\n[incomplete]");
  });
});

describe("ignored folder names", () => {
  test("a glob or the target path that names one includes it, and a scan notes what it skipped", async () => {
    const root = folder({
      "internal/build/build.go": "package build\nfunc Run() {}\n",
      "internal/other/o.go": "package other\nfunc Other() {}\n",
      "out/gen.go": "package out\nfunc Gen() {}\n",
      "node_modules/m/i.js": "function dep() {}\n",
    });
    const named = await shapeTarget(root, { glob: "internal/build/*.go" });
    expect(named.text).toContain("fn Run :2");
    expect(named.text).not.toContain("[skipped");

    const all = await shapeTarget(root, { symbol: "Run" });
    expect(all.text).toBe("1 files\n[no match]\n[skipped build, out: name one in the glob to include it]");
    expect(all.text).not.toContain("node_modules");

    const scoped = await shapeTarget(root, { glob: "internal/other/*.go" });
    expect(scoped.text).not.toContain("[skipped");

    const target = await shapeTarget(join(root, "internal/build"), {});
    expect(target.text).toContain("fn Run :2");
  });
});

describe("regex case", () => {
  test("-m is case-insensitive only when the regex has no uppercase letter", async () => {
    const source = "function a() {\n  const lower = 1;\n}\nfunction b() {\n  const UPPER = 2;\n}\n";
    expect((await shapeSource("case.ts", source, { match: "const [A-Z]+ " })).text).toBe("fn b :4-6 @5");
    expect((await shapeSource("case.ts", source, { match: "const upper" })).text).toBe("fn b :4-6 @5");
  });
});

describe("declaration captures", () => {
  test("Zig lists declarations, not assignments or discards, and names tests from their string", async () => {
    const source = `pub fn f() void {
    var pi: usize = 0;
    pi += 1;
    pi = 3;
    const q = 2;
    _ = q;
}

test "adds numbers" {
    var x: u8 = 0;
    x -= 1;
}
`;
    expect((await shapeSource("z.zig", source)).text).toBe(
      "zig 12L\nfn f :1-7\n var pi :2\n var q :5\nfn adds numbers :9-12\n var x :10",
    );
  });

  test("C# destructors, conversion operators, event fields, indexers and local functions", async () => {
    const source = `class Q {
  ~Q() {}
  public static explicit operator int(Q q) => 1;
  public event EventHandler Changed;
  public int this[int i] => i;
  void Run() {
    int Local() => 1;
  }
}
`;
    expect((await shapeSource("q.cs", source)).text).toBe(
      "csharp 9L\ntype Q {Changed,this} :1-9\n fn ~Q :2\n fn operator int :3\n fn Run :6-8\n  fn Local :7",
    );
  });

  test("anonymous default exports are named default", async () => {
    expect((await shapeSource("d.ts", "export default class {\n  m() {}\n}\n")).text).toBe(
      "typescript 3L\ntype default :1-3\n fn m :2",
    );
    expect((await shapeSource("d.js", "export default function () {\n  return 1;\n}\n")).text).toBe(
      "javascript 3L\nfn default :1-3",
    );
  });

  test("a TypeScript method's range includes its decorators", async () => {
    const source = `export class Dec {
  @Input()
  name = "";

  @HostListener("click")
  @Other()
  onClick() {}
}
`;
    expect((await shapeSource("dec.ts", source, { line: 5 })).text).toBe("@ Dec > onClick\nfn onClick :5-7");
  });
});

describe("binary signatures", () => {
  test("text that starts with PK or BZh is source; real signatures are not", async () => {
    expect((await shapeBytes("pk.py", Buffer.from("PKGS = 1\n\ndef f():\n    pass\n"))).text).toBe("python 4L\nfn f :3-4");
    expect((await shapeBytes("bz.py", Buffer.from("BZh = 1\n"))).text).toBe("python 1L\n[no match]");
    await expect(shapeBytes("a.py", Buffer.from("PK\x03\x04 rest"))).rejects.toThrow("a.py [zip]");
    await expect(shapeBytes("a.py", Buffer.from([0x42, 0x5a, 0x68, 0x39, 0x31, 0x41, 0x59, 0x26, 0x53, 0x59]))).rejects.toThrow(
      "a.py [bzip2]",
    );
  });
});

describe("CLI errors say what failed and what to try", () => {
  test("binary, image, missing path and line-break regex", async () => {
    const root = folder({ "c.ts": "function c() {}\n" });
    writeFileSync(join(root, "x.ts"), Buffer.from([0x61, 0, 0x62]));
    writeFileSync(join(root, "p.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]));
    await expect(main([join(root, "x.ts")])).rejects.toThrow("binary file, not source code: use the binary-peek skill");
    const png = await main([join(root, "p.png")]).then(() => "", (error: Error) => error.message);
    expect(png).toEndWith("p.png: image, not source code. If it is a document scan, use the doc-to-markdown skill");
    expect(png).not.toContain("typescript");
    await expect(main([join(root, "missing.ts")])).rejects.toThrow("no such file or folder. Check the path");
    await expect(main([join(root, "c.ts"), "-m", "a\nb"])).rejects.toThrow("Invalid -m regex: it contains a line break");
  });

  test("an output stays within its budget with the skip notes", async () => {
    const files: Record<string, string> = { "out/x.ts": "function x() {}\n" };
    for (let index = 0; index < 40; index++) files[`src/f${index}.ts`] = `export function longFunctionName${index}() {}\n`;
    const result = await shapeTarget(folder(files), { maxOutput: 80 });
    expect(estimateTokens(result.text)).toBeLessThanOrEqual(80);
    expect(result.text).toContain("[skipped out: name one in the glob to include it]");

    const broken: Record<string, string> = {};
    for (let index = 0; index < 20; index++) broken[`src/a-long-folder-name/broken${index}.js`] = "function b( {\n";
    const cut = await shapeTarget(folder(broken), { symbol: "missing", maxOutput: 50 });
    expect(cut.text).toContain("[more]");
    expect(cut.text).not.toContain("[no match]");
  });
});
