import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Query } from "web-tree-sitter";
import { estimateTokens } from "../../lib/tokens.ts";
import { main } from "../../skills/code-symbol-search/scripts/code-symbol-search.ts";
import { LARGE_FILE_BYTES, shapeBytes } from "../../skills/code-symbol-search/scripts/lib/file.ts";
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
  test("a file over 2 MiB is outlined, in a folder after the smaller files, by name and from stdin", async () => {
    const declarations = Array.from({ length: 66_000 }, (_, index) => `export function generated${index}() { return ${index}; }\n`).join("");
    expect(declarations.length).toBeGreaterThan(LARGE_FILE_BYTES + 1024 * 1024);
    const root = folder({ "z.ts": "export function z() {}\n", "a-gen.ts": declarations });
    const result = await shapeTarget(root, { maxOutput: 40_000 });
    expect(result.text).toContain("z.ts 1L\nfn z :1");
    expect(result.text.indexOf("z.ts 1L")).toBeLessThan(result.text.indexOf("a-gen.ts 66000L"));
    expect(result.text).not.toContain("[skipped");
    const named = await shapeTarget(join(root, "a-gen.ts"), { symbol: "generated65999" });
    expect(named.text).toBe("fn generated65999 :66000");
    const piped = await shapeBytes("gen.ts", Buffer.from(declarations), { symbol: "generated30000" });
    expect(piped.text).toBe("fn generated30000 :30001");
  });

  test("files a folder scan has no time left for are counted in a note", async () => {
    const root = folder({ "a.ts": "export function a() {}\n", "b.ts": "export function b() {}\n" });
    let calls = 0;
    const now = spyOn(Date, "now").mockImplementation(() => (calls++ === 0 ? 0 : 1e12));
    try {
      const scan = await shapeTarget(root, {});
      expect(scan.text).toBe("2 files\n[2 files not outlined within the scan's time budget: name a file to outline it]");
    } finally {
      now.mockRestore();
    }
  });

  test("the time note fits the output budget wherever the time runs out", async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 12; index++) files[`src/f${index}.ts`] = `export function longFunctionName${index}() {}\n`;
    const root = folder(files);
    const realNow = Date.now.bind(Date);
    const original = Query.prototype.captures;
    for (let after = 1; after <= 6; after++) {
      let late = false;
      let count = 0;
      const now = spyOn(Date, "now").mockImplementation(() => realNow() + (late ? 1e9 : 0));
      const captures = spyOn(Query.prototype, "captures").mockImplementation(function (this: Query, ...args) {
        const result = original.apply(this, args);
        if (++count >= after) late = true;
        return result;
      });
      try {
        const scan = await shapeTarget(root, { maxOutput: 70 });
        expect(estimateTokens(scan.text)).toBeLessThanOrEqual(70);
        if (!scan.text.includes("[more]")) expect(scan.text).toContain("not outlined within the scan's time budget");
      } finally {
        captures.mockRestore();
        now.mockRestore();
      }
    }
  });

  test("a query stopped by its time budget ends with [incomplete], and a named file has no time budget", async () => {
    const source = Array.from({ length: 20_000 }, (_, index) => `function f${index}() {}\n`).join("");
    const realNow = Date.now.bind(Date);
    let late = false;
    const now = spyOn(Date, "now").mockImplementation(() => realNow() + (late ? 1e9 : 0));
    const original = Query.prototype.captures;
    const captures = spyOn(Query.prototype, "captures").mockImplementation(function (this: Query, ...args) {
      late = true;
      return original.apply(this, args);
    });
    try {
      const limited = await shapeSource("slow.js", source, { timeBudgetMs: 60_000 });
      expect(limited.queryLimited).toBe(true);
      expect(limited.text).toEndWith("\n[incomplete]");
      late = false;
      const whole = await shapeSource("slow.js", source, { symbol: "f19999" });
      expect(whole.text).toBe("fn f19999 :20000");
    } finally {
      captures.mockRestore();
      now.mockRestore();
    }
  });

  test("a -m regex of any length is searched", async () => {
    const root = folder({ "a.ts": "export function needle() {}\n" });
    const pattern = `needle|${Array.from({ length: 200 }, (_, index) => `absent${index}`).join("|")}`;
    expect(pattern.length).toBeGreaterThan(500);
    expect((await shapeTarget(join(root, "a.ts"), { match: pattern })).text).toContain("fn needle");
  });

  // Root reads past mode 000, and on Windows chmod only sets the read-only flag, so neither can make a file unreadable.
  test.skipIf(isRoot || process.platform === "win32")("unreadable folders and files are counted in outline, -m and glob scans", async () => {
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
    expect(all.text).toBe("1 file\n[no match]\n[skipped build, out: name one in the glob to include it]");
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
  test("Zig lists declarations, not locals, assignments or discards, and names tests from their string", async () => {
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
      "zig 12L\nfn f :1-7\nfn adds numbers :9-12",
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

describe("pointers to other skills", () => {
  test("SQL schema files and Parquet point to schema-peek", async () => {
    const root = folder({ "schema.sql": "CREATE TABLE t (id int);\n", "schema.ddl": "CREATE TABLE t (id int);\n", "rows.parquet": "PAR1\0\0PAR1", "noext": "PAR1\0\0PAR1" });
    for (const name of ["schema.sql", "schema.ddl", "rows.parquet", "noext"]) {
      await expect(main([join(root, name)])).rejects.toThrow(`${name}: data, contract, SQL schema or database: use the schema-peek skill`);
    }
  });
});

describe("binary signatures", () => {
  test("text that starts with PK or BZh is source; real signatures are not", async () => {
    expect((await shapeBytes("pk.py", Buffer.from("PKGS = 1\n\ndef f():\n    pass\n"))).text).toBe("python 4L\nvar PKGS :1\nfn f :3-4");
    expect((await shapeBytes("bz.py", Buffer.from("BZh = 1\n"))).text).toBe("python 1L\nvar BZh :1");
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
    expect(png).toEndWith("p.png: image, not source code. If it is a document scan, use the to-markdown skill");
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
    const whole = await shapeTarget(folder({ "a.js": "function b( {\n", "c.js": "function c() {}\n" }), { symbol: "missing" });
    expect(whole.text).toBe("2 files\na.js 1L errors=1\n[no match]\n[incomplete]");
  });
});

describe("declarations named and listed in every common form", () => {
  test("C# fields are named after their declarators, not their types", async () => {
    const source = `class Foo {
  [Obsolete]
  private Foo _f;
  private int a, b;
  private List<Foo> _list = new();
  public Foo Prop { get; set; }
}
`;
    expect((await shapeSource("f.cs", source)).text).toBe("csharp 7L\ntype Foo {_f,a,b,_list,Prop} :1-7");
    expect((await shapeSource("f.cs", source, { symbol: "b" })).text).toBe("prop b :4");
    expect((await shapeSource("f.cs", source, { symbol: "_f" })).text).toBe("prop _f :2-3");
    const razor = "@code {\n    private Foo _f;\n}\n";
    expect((await shapeSource("p.razor", razor)).text).toBe("razor 3L\nsec code :1-3\n prop _f :2");
  });

  test("C# operators are named by their token", async () => {
    const source = `class Foo {
  public static Foo operator +(Foo a, Foo b) => a;
  public static Foo operator checked -(Foo a) => a;
  public static bool operator ==(Foo a, Foo b) => true;
  public static implicit operator int(Foo f) => 0;
  void method() {}
}
`;
    expect((await shapeSource("o.cs", source)).text).toBe(
      "csharp 7L\ntype Foo :1-7\n fn operator + :2\n fn operator checked - :3\n fn operator == :4\n fn operator int :5\n fn method :6",
    );
  });

  test("Go type aliases are types, alone or grouped", async () => {
    const source = "package p\n\ntype B = int\n\ntype (\n\tC = string\n\tD int\n)\n";
    expect((await shapeSource("a.go", source)).text).toBe("go 8L\ntype B :3\ntype C :6\ntype D :7");
  });

  test("anonymous default arrow functions are named default", async () => {
    expect((await shapeSource("d.ts", "export default () => 1\n")).text).toBe("typescript 1L\nfn default :1");
    expect((await shapeSource("d.js", "export default async () => {\n  return 2;\n}\n")).text).toBe(
      "javascript 3L\nfn default :1-3",
    );
  });

  test("Python module assignments, class attributes and a method named method", async () => {
    const source = `MAX = 10
name: str = "x"
a, b = 1, 2


@dataclass
class Point:
    x: int
    LIMIT = 5

    def method(self):
        total = 0
        return total
`;
    expect((await shapeSource("p.py", source)).text).toBe(
      "python 13L\nvar MAX :1\nvar name :2\nvar a :3\nvar b :3\ntype Point {x,LIMIT} :6-13\n fn method :11-13",
    );
  });

  test("Rust associated types and attribute ranges", async () => {
    const source = `trait Area {
    type Output;
    fn area(&self) -> f64;
}

#[derive(Debug)]
#[repr(C)]
struct Point {
    x: i32,
}
`;
    expect((await shapeSource("a.rs", source)).text).toBe(
      "rust 10L\ntype Area :1-4\n type Output :2\n fn area :3\ntype Point {x} :6-10",
    );
  });

  test("Zig container declarations are types with their fields; error sets are not named after a member", async () => {
    const source = `pub const Point = struct {
    x: i32,

    pub fn init(x: i32) Point {
        return .{ .x = x };
    }
};
const Color = enum { red, green };
pub const FileError = error{ NotFound, Denied };
const Handle = opaque {};
var global: i32 = 0;
`;
    expect((await shapeSource("p.zig", source)).text).toBe(
      "zig 11L\ntype Point {x} :1-7\n fn init :4-6\ntype Color {red,green} :8\ntype FileError :9\ntype Handle :10\nvar global :11",
    );
  });

  test("Java fields list every declarator, and a Python name assigned twice is listed once", async () => {
    const java = "class A {\n  int a, b;\n  static final String NAME = \"x\";\n}\ninterface I {\n  int MAX = 1, MIN = 0;\n}\n";
    expect((await shapeSource("A.java", java)).text).toBe("java 7L\ntype A {a,b,NAME} :1-4\ntype I {MAX,MIN} :5-7");
    expect((await shapeSource("A.java", java, { symbol: "b" })).text).toBe("prop b :2");
    const python = "args = 1\nargs = 2\nx, args = 3, 4\nclass C:\n    args = 5\n    args = 6\n";
    expect((await shapeSource("m.py", python)).text).toBe("python 6L\nvar args :1\nvar x :3\ntype C {args} :4-6");
  });

  test("Zig lists file and container constants, not locals inside functions, tests or comptime blocks", async () => {
    const source = `const std = @import("std");
pub const P = struct {
    const inner = 3;
    pub fn f() void {
        var local: i32 = 1;
        _ = local;
    }
};
test "t" {
    const q = 1;
    _ = q;
}
comptime {
    const c = 1;
    _ = c;
}
`;
    expect((await shapeSource("l.zig", source)).text).toBe("zig 16L\nvar std :1\ntype P :2-8\n var inner :3\n fn f :4-7\nfn t :9-12");
  });

  test("-k keeps the named kinds, with the declarations that enclose them as context", async () => {
    const source = `export interface Shape { area(): number; side: number }
export class Square implements Shape {
  side = 1;
  area() { return this.side ** 2; }
}
export const LIMIT = 3;
export function build(): Square {
  type Local = { n: number };
  return new Square();
}
`;
    const kinds = (...names: ("fn" | "type" | "var" | "prop" | "impl")[]) => ({ kinds: new Set(names) });
    expect((await shapeSource("k.ts", source)).text).toBe(
      "typescript 10L\ntype Shape {side} :1\n fn area :1\ntype Square {side} :2-5\n fn area :4\nvar LIMIT :6\nfn build :7-10\n type Local {n} :8",
    );
    // A type keeps its nested types, and a function stays only as the context of a type declared inside it.
    expect((await shapeSource("k.ts", source, kinds("type"))).text).toBe(
      "typescript 10L\ntype Shape :1\ntype Square :2-5\nfn build :7-10\n type Local :8",
    );
    expect((await shapeSource("k.ts", source, kinds("fn"))).text).toBe(
      "typescript 10L\ntype Shape :1\n fn area :1\ntype Square :2-5\n fn area :4\nfn build :7-10",
    );
    expect((await shapeSource("k.ts", source, kinds("var"))).text).toBe("typescript 10L\nvar LIMIT :6");
    expect((await shapeSource("k.ts", source, kinds("type", "prop"))).text).toBe(
      "typescript 10L\ntype Shape {side} :1\ntype Square {side} :2-5\nfn build :7-10\n type Local {n} :8",
    );
    expect((await shapeSource("k.ts", source, kinds("impl"))).text).toBe("typescript 10L\n[no match] kinds here: fn, prop, type, var");
    // With -s the kind chooses between declarations of one name, and the match keeps its members.
    expect((await shapeSource("k.ts", source, { symbol: "area", ...kinds("fn") })).text).toBe("fn area :1\nfn area :4");
    expect((await shapeSource("k.ts", source, { symbol: "Square", ...kinds("type") })).text).toBe("type Square {side} :2-5\n fn area :4");
    expect((await shapeSource("k.ts", source, { symbol: "Square", ...kinds("fn") })).text).toBe("[no match]");
  });

  test("-k in a folder lists only the files that have the kind, and config files only for their own kinds", async () => {
    const root = mkdtempSync(join(tmpdir(), "symbol-kinds-"));
    roots.push(root);
    writeFileSync(join(root, "a.ts"), "export type A = { x: number };\nexport function f() {}\n");
    writeFileSync(join(root, "b.ts"), "export function g() {}\n");
    writeFileSync(join(root, "c.json"), '{"name": "x"}\n');
    expect(await main([root])).toBe("3 files\na.ts 2L\ntype A {x} :1\nfn f :2\nb.ts 1L\nfn g :1\nc.json");
    expect(await main([root, "-k", "type"])).toBe("3 files\na.ts 2L\ntype A :1");
    expect(await main([root, "-k", "key"])).toBe("3 files\nc.json 1L\nkey name :1");
    expect(await main([root, "-k", "impl"])).toBe("3 files\n[no match]");
    await expect(main([root, "-k", "class"])).rejects.toThrow('-k: unknown kind "class". Use the kinds an outline prints: elem, fn');
    await expect(main([join(root, "a.ts"), "-k", "fn", "-l", "2"])).rejects.toThrow("-k filters an outline or -s");
    await expect(main([join(root, "a.ts"), "-k", ","])).rejects.toThrow("-k needs a kind");
  });
});
