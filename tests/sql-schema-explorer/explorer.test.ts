import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mini } from "./fixtures/mini.ts";

const ROOT = new URL("../../skills/sql-schema-explorer/scripts/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const CLI = join(ROOT, "explorer.ts");
const STUB = new URL("./fixtures/stub-deps.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const FAKE = new URL("./fixtures/fake-sqlgo.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
let dir = "";

const cli = (args: string[], env: Record<string, string> = {}) => {
  const p = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: { ...process.env, SQL_SCHEMA_EXPLORER_DEPS: STUB, SQL_SCHEMA_EXPLORER_TMP: join(dir, "tmp"), SQLGO_BIN: FAKE, FAKE_SQLGO_MODE: "ok", ...env },
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sse-cli-"));
  writeFileSync(join(dir, "schema.json"), JSON.stringify(mini()));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("explorer CLI (file source, stub analysis/render)", () => {
  const out = () => join(dir, "docs", "db.html");
  const overlayPath = () => join(dir, "docs", "db.overlay.json");
  let work = "";

  test("fresh prepare drafts the overlay and asks for decisions", () => {
    const r = cli(["prepare", "--out", out(), "--source", join(dir, "schema.json")]);
    expect(r.code).toBe(0);
    const [first] = r.out.split("\n");
    expect(first).toMatch(/^STATUS: decisions-needed \(\d+\)$/);
    work = /work dir: (.+)/.exec(r.out)![1]!.trim();
    expect(r.out).toContain("## Areas");
    const overlay = JSON.parse(readFileSync(overlayPath(), "utf8"));
    expect(overlay.source).toEqual({ kind: "file", path: "../schema.json" });
    expect(overlay.temporary).toEqual(["temp_*"]);
    expect(existsSync(out())).toBe(false);
  });

  test("a repeated prepare before the first build still lists every decision", () => {
    const sections = (text: string) => [...text.matchAll(/^## (Areas|Temporary data|Joins to decide|Map rows|Descriptions needed)/gm)].map((m) => m[1]);
    const other = join(dir, "repeat", "db.html");
    const first = cli(["prepare", "--out", other, "--source", join(dir, "schema.json")]);
    const second = cli(["prepare", "--out", other, "--source", join(dir, "schema.json")]);
    expect(sections(first.out)).toContain("Areas");
    expect(sections(first.out)).toContain("Temporary data");
    expect(sections(second.out)).toEqual(sections(first.out));
    expect(second.out.split("\n")[0]).toBe(first.out.split("\n")[0]!);
    expect(existsSync(other)).toBe(false);
  });

  test("the page holds excluded tables by name only and no column defaults; builds from the page stay identical", () => {
    const s = mini();
    s.tables.push({ schema: "hr", name: "Pay", kind: "table", primaryKey: ["id"], unique: [], foreignKeys: [], columns: [{ name: "id", type: "int", nullable: false, pk: true }, { name: "ssn_hidden", type: "int", nullable: true }] });
    s.tables[0]!.columns[1]!.default = "('default_hidden')";
    s.moduleJoins = [{ from: "hr.Pay.ssn_hidden", to: "Albums.id", module: "m" }];
    const source = join(dir, "pay.json"), page = join(dir, "pay", "db.html"), overlay = join(dir, "pay", "db.overlay.json"), tmp = { SQL_SCHEMA_EXPLORER_TMP: join(dir, "pay-tmp") };
    writeFileSync(source, JSON.stringify(s));
    cli(["prepare", "--out", page, "--source", source], tmp);
    const o = JSON.parse(readFileSync(overlay, "utf8"));
    for (const [area, list] of Object.entries(o.areas as Record<string, string[]>)) { o.areas[area] = list.filter((t) => t !== "hr.Pay"); if (!o.areas[area].length) delete o.areas[area]; }
    writeFileSync(overlay, JSON.stringify({ ...o, exclude: ["hr.Pay"] }));
    expect(cli(["build", "--out", page], tmp).err).toBe("");
    const html = readFileSync(page, "utf8");
    expect(html).not.toContain("ssn_hidden");
    expect(html).not.toContain("default_hidden");
    rmSync(tmp.SQL_SCHEMA_EXPLORER_TMP, { recursive: true, force: true });
    expect(cli(["build", "--out", page], tmp).code).toBe(0);
    expect(readFileSync(page, "utf8")).toBe(html);
    const refresh = cli(["prepare", "--out", page], tmp);
    expect(refresh.out).toContain("1 excluded");
    expect(refresh.out).not.toContain("drift:");
    rmSync(tmp.SQL_SCHEMA_EXPLORER_TMP, { recursive: true, force: true });
    writeFileSync(overlay, JSON.stringify({ ...o, areas: { ...o.areas, Pay: ["hr.Pay"] } }));
    expect(cli(["build", "--out", page], tmp).err).toContain("no longer excluded: hr.Pay\nThe page stores excluded tables by name only (hr.Pay); run prepare");
    expect(cli(["prepare", "--out", page], tmp).out).toContain("hr.Pay: id ssn_hidden");
  });

  test("file problems are reported without a stack trace", () => {
    for (const args of [["check", join(dir, "none.html")], ["prepare", "--out", out(), "--source", join(dir, "schema.json"), "--code", join(dir, "nope")]]) {
      const r = cli(args);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/^error: /);
      expect(r.err).not.toContain("    at ");
    }
  });

  test("unsupported drivers and SQLite files that do not fit are refused before anything is opened", () => {
    const page = join(dir, "engines", "db.html"), missing = join(dir, "missing.db"), text = join(dir, "text.db");
    writeFileSync(text, "not a database");
    expect(cli(["prepare", "--out", page, "--conn", "Ora", "--database", "x"]).err).toContain("does not support the oracle driver");
    expect(cli(["prepare", "--out", page, "--database", missing]).err).toContain("a first extraction needs --conn");
    expect(cli(["prepare", "--out", page, "--database", text]).err).toContain("a first extraction needs --conn");
    expect(existsSync(missing)).toBe(false);
  });

  test("an unknown option is named in the error", () => {
    const r = cli(["prepare", "--out", out(), "--sorce", join(dir, "schema.json")]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown option --sorce");
  });

  test("build writes a verified page; rebuild is byte-identical; check passes", () => {
    const o = JSON.parse(readFileSync(overlayPath(), "utf8"));
    o.tables = { ...o.tables, Albums: "Albums.", Photos: "Photos.", Employees: "People.", Tasks: "Work." };
    o.joins = { "Tasks.object_id": { to: ["Photos.id", "Albums.id"], by: "object_type", when: { "Photos.id": "photo", "Albums.id": "album" } }, "Photos.maybe_album": null };
    writeFileSync(overlayPath(), JSON.stringify(o, null, 2));
    const b = cli(["build", "--out", out()]);
    expect(b.err).toBe("");
    expect(b.code).toBe(0);
    expect(b.out).toMatch(/^built .*db\.html/);
    expect(b.out).toMatch(/refs: fk 0, confirmed 1, code 0, inferred \d+; composite 0; rejected 1/);
    const first = readFileSync(out(), "utf8");
    expect(cli(["build", "--out", out()]).code).toBe(0);
    expect(readFileSync(out(), "utf8")).toBe(first);
    const c = cli(["check", out()]);
    expect(c.code).toBe(0);
    expect(c.out).toMatch(/^ok /);
  });

  test("clean refresh builds in one call", () => {
    const r = cli(["prepare", "--out", out()]);
    expect(r.out.split("\n")[0]).toBe("STATUS: built");
    expect(r.code).toBe(0);
  });

  test("decisions lost since the last build are reported by prepare and build", () => {
    const saved = readFileSync(overlayPath(), "utf8");
    const o = JSON.parse(saved);
    delete o.tables.Albums;
    delete o.joins["Photos.maybe_album"];
    writeFileSync(overlayPath(), JSON.stringify(o, null, 2));
    const p = cli(["prepare", "--out", out()]);
    expect(p.out.split("\n")[0]).toMatch(/^STATUS: decisions-needed \(\d+\)$/);
    expect(p.out).toContain("## Decisions removed since last build (2; restore them or confirm the removal)\ndescription of Albums\njoin rejection Photos.maybe_album: null");
    const b = cli(["build", "--out", out()]);
    expect(b.code).toBe(0);
    expect(b.out).toContain("  warning: 2 decisions from the last build are missing from the overlay although their tables/columns still exist; restore them or confirm the removal\n    removed: description of Albums\n    removed: join rejection Photos.maybe_album: null");
    expect(cli(["build", "--out", out()]).out).not.toContain("decisions from the last build");
    writeFileSync(overlayPath(), saved);
    expect(cli(["build", "--out", out()]).code).toBe(0);
  });

  test("build without a work dir uses the embedded snapshot; stale work dir warns", () => {
    const html = readFileSync(out(), "utf8");
    rmSync(work, { recursive: true, force: true });
    expect(cli(["build", "--out", out()]).code).toBe(0);
    expect(readFileSync(out(), "utf8")).toBe(html);
    cli(["prepare", "--out", out()]);
    const meta = JSON.parse(readFileSync(join(work, "meta.json"), "utf8"));
    writeFileSync(join(work, "meta.json"), JSON.stringify({ ...meta, baseFingerprint: "x", fingerprint: "y" }));
    const b = cli(["build", "--out", out()]);
    expect(b.out).toContain("note: work dir stale; run prepare to re-extract");
  });

  test("validation errors fail the build with exit 1", () => {
    const o = JSON.parse(readFileSync(overlayPath(), "utf8"));
    const saved = JSON.stringify(o, null, 2);
    o.notes = { "Photos.nope": "x" };
    writeFileSync(overlayPath(), JSON.stringify(o));
    const b = cli(["build", "--out", out()]);
    expect(b.code).toBe(1);
    expect(b.err).toContain("error: notes: unknown column Photos.nope");
    writeFileSync(overlayPath(), '{"version": 1,\n "title": x}');
    expect(cli(["build", "--out", out()]).err).toMatch(/JSON error unexpected character "x" at line 2, column 11/);
    writeFileSync(overlayPath(), saved);
  });

  test("missing overlay is recovered from the embedded payload", () => {
    const saved = readFileSync(overlayPath(), "utf8");
    rmSync(overlayPath());
    const r = cli(["prepare", "--out", out()]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("recovered the overlay");
    expect(JSON.parse(readFileSync(overlayPath(), "utf8")).joins).toEqual(JSON.parse(saved).joins);
  });

  test("refuses to overwrite a non-generated page without --force", () => {
    const hand = join(dir, "hand", "page.html");
    mkdirSync(join(dir, "hand"), { recursive: true });
    writeFileSync(hand, "<html>hand made</html>");
    const r = cli(["prepare", "--out", hand, "--source", join(dir, "schema.json")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not a generated page; move it or pass --force");
    expect(cli(["prepare", "--out", hand, "--source", join(dir, "schema.json"), "--force"]).code).toBe(0);
  });

  test("usage errors exit 2", () => {
    expect(cli(["prepare"]).code).toBe(2);
    expect(cli(["bogus"]).code).toBe(2);
    expect(cli(["--help"]).code).toBe(0);
  });
});

describe("explorer CLI (live source through a fake sqlgo)", () => {
  const doc = JSON.stringify({
    database: "db1", serverVersion: "16", collation: "SQL_Latin1_General_CP1_CI_AS",
    objects: [
      { schema: "dbo", name: "Photos", kind: "table", comment: null, columns: [{ ordinal: 1, name: "Id", baseType: "int", userType: false, maxLength: 4, precision: 10, scale: 0, nullable: false, identity: true, computed: false, default: null, comment: null }], indexes: [{ name: "PK", primary: true, unique: true, columns: [{ c: "Id" }] }], foreignKeys: null },
    ],
    modules: [{ schema: "dbo", name: "v", type: "V", definition: "SELECT 1" }],
  });
  test("first extraction needs --conn; refresh finds the connection by server", () => {
    const out = join(dir, "live", "db.html");
    expect(cli(["prepare", "--out", out, "--database", "db1"], { FAKE_SQLGO_DOC: doc }).err).toContain("--conn");
    const r = cli(["prepare", "--out", out, "--conn", "Catalog", "--database", "db1"], { FAKE_SQLGO_DOC: doc });
    expect(r.err).toBe("");
    const overlay = JSON.parse(readFileSync(join(dir, "live", "db.overlay.json"), "utf8"));
    expect(overlay.source).toEqual({ dialect: "mssql", server: "SQL1.example.org", database: "db1" });
    const work = /work dir: (.+)/.exec(r.out)![1]!.trim();
    expect(JSON.stringify(JSON.parse(readFileSync(join(work, "schema.json"), "utf8")))).not.toContain("SELECT 1");
    expect(readFileSync(join(work, "raw.json"), "utf8")).toContain("SELECT 1");
    const again = cli(["prepare", "--out", out], { FAKE_SQLGO_DOC: doc });
    expect(again.err).toBe("");
    expect(again.out).toMatch(/^STATUS: /);
    const meta = JSON.parse(readFileSync(join(work, "meta.json"), "utf8"));
    expect(meta.generated).toMatchObject({ dialect: "mssql", server: "SQL1.example.org", database: "db1" });
    expect(cli(["prepare", "--out", out], { FAKE_SQLGO_DOC: doc, FAKE_SQLGO_MODE: "exit3" }).err).toContain("sqlgo database error");
  });
});
