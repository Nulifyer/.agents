import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JoinSpec, Overlay, Provenance } from "../../skills/sql-schema-explorer/scripts/lib/types.ts";
import { Catalog, checkOverlay, pageOverlay } from "../../skills/sql-schema-explorer/scripts/lib/overlay.ts";
import { resolve, type CodeJoinsEvidence } from "../../skills/sql-schema-explorer/scripts/lib/resolve.ts";
import { boundaryErrors, citationErrors } from "../../skills/sql-schema-explorer/scripts/lib/verify.ts";
import type { CodeScan } from "../../skills/sql-schema-explorer/scripts/lib/code/scan.ts";
import { buildReview } from "../../skills/sql-schema-explorer/scripts/lib/review.ts";
import * as stub from "./fixtures/stub-deps.ts";
import { mini, table } from "./fixtures/mini.ts";

const generated: Provenance = { dialect: "mssql", server: "h", database: "db1", user: "u", at: "2026-12-09T00:00:00.000Z" };
const schema = () => {
  const s = mini([
    table("tblRider", ["riderCode", "Region", "StationCode"], { primaryKey: ["riderCode", "StationCode"] }),
    table("tblTrip", ["riderCode", "Region", "AgentID", "created_by", "status"], { primaryKey: [] }),
    table("Employees", ["id", "name"]),
    table("Statuss", ["id"]),
    table("Orders", ["id", "a", "b"]),
    table("Lines", ["id", "order_a", "order_b"]),
  ]);
  s.tables.find((t) => t.name === "Lines")!.foreignKeys.push({ columns: ["order_a", "order_b"], table: "Orders", refColumns: ["a", "b"] });
  return s;
};
const base = (): Overlay => ({ version: 1, title: "T", source: { dialect: "mssql", server: "h", database: "db1" }, areas: { All: ["*"] } });
const code: CodeJoinsEvidence = {
  codeJoins: [
    { from: ["tblTrip.riderCode"], to: ["tblRider.riderCode"], with: [["Region", "Region"]], tier: "high" },
    { from: ["tblTrip.created_by"], to: ["Employees.id"], tier: "medium" },
    { from: ["tblTrip.AgentID"], to: ["Employees.id"], tier: "high" },
  ],
  discriminators: {},
};
const run = (o: Overlay, c: CodeJoinsEvidence | null = code) => {
  const s = schema();
  const check = checkOverlay(new Catalog(s), o);
  return resolve(s, o, stub.analyze(s, { ignore: new Set() }), generated, check, stub, c);
};
const refOf = (r: ReturnType<typeof run>, from: string) => r.payload.refs.find((x) => x.from.join(".") === from);

describe("precedence with code evidence", () => {
  test("code refs carry companions; null joinRules do not hide code but still reject guesses", () => {
    const r = run({ ...base(), joinRules: [{ match: "*.*", to: null }] });
    expect(refOf(r, "tblTrip.riderCode")).toEqual({ from: ["tblTrip", "riderCode"], to: [["tblRider", "riderCode"]], kind: "code", with: [["Region", "Region"]] });
    expect(refOf(r, "tblTrip.created_by")?.kind).toBe("code");
    expect(refOf(r, "tblTrip.status")).toBeUndefined();
    expect(r.rejected).toEqual(["tblTrip.status"]);
    expect(r.warnings.join()).toContain('"*.*" with to: null rejects 1 of 1');
  });
  test("joins key and non-null rule override code and are listed as conflicts", () => {
    const r = run({ ...base(), joins: { "tblTrip.created_by": null, "tblTrip.AgentID": { to: ["Employees.id"], why: "matches code" } }, joinRules: [{ match: "tblTrip.riderCode", to: "Employees.id" }] });
    expect(refOf(r, "tblTrip.created_by")).toBeUndefined();
    expect(refOf(r, "tblTrip.AgentID")?.kind).toBe("confirmed");
    expect(refOf(r, "tblTrip.riderCode")).toEqual({ from: ["tblTrip", "riderCode"], to: [["Employees", "id"]], kind: "confirmed" });
    expect(r.conflicts).toEqual([
      { column: "tblTrip.riderCode", code: ["tblRider.riderCode"], overlay: ["Employees.id"], by: "joinRules" },
      { column: "tblTrip.created_by", code: ["Employees.id"], overlay: null, by: "joins" },
    ]);
  });
  test("declared composite FKs are one ref; overlay `with` becomes Ref.with", () => {
    const r = run({ ...base(), joins: { "tblTrip.AgentID": { to: ["tblRider.riderCode"], with: { region: "REGION" } } } }, null);
    expect(refOf(r, "Lines.order_a")).toEqual({ from: ["Lines", "order_a"], to: [["Orders", "a"]], kind: "fk", with: [["order_b", "b"]] });
    expect(refOf(r, "Lines.order_b")).toBeUndefined();
    expect(refOf(r, "tblTrip.AgentID")?.with).toEqual([["Region", "Region"]]);
  });
  test("an overlay entry that confirms the code target keeps the code's composite companions", () => {
    const r = run({ ...base(), joins: { "tblTrip.riderCode": { to: ["tblRider.riderCode"] } } });
    expect(refOf(r, "tblTrip.riderCode")).toEqual({ from: ["tblTrip", "riderCode"], to: [["tblRider", "riderCode"]], kind: "confirmed", with: [["Region", "Region"]] });
    expect(r.conflicts).toEqual([]);
  });
  test("several code targets render as one polymorphic code ref", () => {
    const r = run(base(), { codeJoins: [{ from: ["tblTrip.status"], to: ["Statuss.id", "Employees.id"], tier: "high" }], discriminators: {} });
    expect(refOf(r, "tblTrip.status")).toEqual({ from: ["tblTrip", "status"], to: [["Employees", "id"], ["Statuss", "id"]], kind: "code", poly: true });
  });
  test("`with` validation", () => {
    const c = new Catalog(schema());
    const errors = (spec: unknown) => checkOverlay(c, { ...base(), joins: { "tblTrip.AgentID": spec as JoinSpec } }).errors.join("\n");
    expect(errors({ to: ["tblRider.riderCode", "Employees.id"], by: "status", with: { Region: "Region" } })).toContain("needs exactly one target");
    expect(errors({ to: ["tblRider.riderCode"], with: { Nope: "Region" } })).toContain("Nope is not a column of tblTrip");
    expect(errors({ to: ["tblRider.riderCode"], with: { Region: "Nope" } })).toContain("Nope is not a column of tblRider");
    expect(errors({ to: ["tblRider.riderCode"], why: "a\nb" })).toContain("why: contains a newline");
  });
});

describe("payload boundary with code evidence", () => {
  const o = (): Overlay => ({ ...base(), source: { dialect: "mssql", server: "h", database: "db1", code: ["..", { path: "../.sql", exclude: [".old/**"] }] }, joins: { "tblTrip.AgentID": { to: ["Employees.id"], why: "seen in Foo.cs" } } });
  test("payload overlay drops why and source.code; evidence and codeFingerprint are embedded", () => {
    const r = run(o());
    expect(r.payload.overlay.source).toEqual({ dialect: "mssql", server: "h", database: "db1" });
    expect(r.payload.overlay.joins!["tblTrip.AgentID"]).toEqual({ to: ["Employees.id"] });
    expect(r.payload.evidence).toEqual(code);
    expect(r.payload.codeFingerprint).toMatch(/^[0-9a-f]{40}$/);
    expect(boundaryErrors(r.payload)).toEqual([]);
    expect(pageOverlay(o()).source).not.toHaveProperty("code");
    expect(run(o(), null).payload).not.toHaveProperty("evidence");
  });
  test("verify rejects why, source.code, citation keys, and source paths in free text", () => {
    const p = run(o()).payload;
    Object.assign(p.overlay.joins!["tblTrip.AgentID"]!, { why: "x" });
    p.overlay.source.code = [".."];
    Object.assign(p.evidence!.codeJoins[0]!, { sites: [] });
    p.tables[0]!.description = "Filled by Bikes.Web/Data/Repo.cs nightly";
    p.tables[0]!.columns[0]![3] = "see dbo.app_spGet.sql:42";
    p.tables[1]!.columns[0]![3] = "tblTrip.ts";
    const e = boundaryErrors(p).join("\n");
    expect(e).toContain("overlay.joins.tblTrip.AgentID.why must not be embedded");
    expect(e).toContain("overlay.source.code must not be embedded");
    expect(e).toContain("evidence.codeJoins[0].sites looks like a source citation");
    expect(e).toContain("cites a source path (Bikes.Web/Data/Repo.cs)");
    expect(e).toContain("cites a source path (app_spGet.sql:42)");
    expect(citationErrors(p).join()).not.toContain("tblTrip.ts");
  });
});

describe("review: From code", () => {
  test("lists low pairs with a site, conflicts, unused tables, file counts on first scan; counts items", () => {
    const s = schema();
    const o: Overlay = { ...base(), joins: { "tblTrip.created_by": null } };
    const evidence = { joins: [
      { from: ["tblTrip.created_by"], to: ["Employees.id"], source: "sql" as const, statements: 1 },
      { from: ["tblTrip.status"], to: ["Statuss.id"], source: "sql" as const, statements: 0 },
    ], discriminators: {}, usage: { tblRider: 0, tblTrip: 2, Employees: 1, Statuss: 0, Orders: 0, Lines: 0 }, docs: {} };
    const analysis = stub.analyze(s, { ignore: new Set(), code: evidence });
    const check = checkOverlay(new Catalog(s), o);
    const resolved = resolve(s, o, stub.analyze(s, { ignore: new Set() }), generated, check, stub, { codeJoins: [{ from: ["tblTrip.created_by"], to: ["Employees.id"], tier: "medium" }], discriminators: {} });
    const scan: CodeScan = { joins: [{ ...evidence.joins[1]!, sites: [{ path: "C:/repo/a.sql", line: 7 }] }], discriminators: {}, usage: evidence.usage, docs: {}, files: { ".sql": 2 }, skipped: [],
      polymorphic: {}, unmatched: [{ text: "EF: Orders (boss) -> Employees", site: { path: "C:/repo/m.cs", line: 4 } }],
      mentions: { agentid: [{ path: "C:/repo/b.cs", line: 9 }, { path: "C:/repo/c.cs", line: 2 }], createdby: [{ path: "C:/repo/d.cs", line: 1 }] },
      stats: { files: 2, units: 2, statements: 3, duplicateStatements: 1, pairs: 2, unresolvedTemp: 0, tools: { EF: { stated: 3, matched: 2 }, LINQ: { stated: 0, matched: 0 } }, ms: 1 } };
    const rev = buildReview({ mode: "refresh", schema: s, previous: s, overlay: o, analysis: stub.analyze(s, { ignore: new Set() }), check, resolved, reviewPath: "r.md", code: { scan, analysis, previous: null, firstScan: true, docsDrafted: [], notes: [] } });
    const section = rev.full.split("## ").find((x) => x.startsWith("From code"))!;
    expect(section).toContain("accepted 0 high + 1 medium code joins");
    expect(section).toContain("files per directory: .sql 2");
    expect(section).toContain("low   tblTrip.status = Statuss.id (code)  C:/repo/a.sql:7");
    expect(section).toContain("conflict tblTrip.created_by: code says Employees.id, joins says null");
    expect(section).toContain("unused by code (4): Lines Orders Statuss tblRider");
    expect(section).toContain("(found in the database / stated): EF 2/3\n");
    const leads = rev.full.split("## ").find((x) => x.startsWith("Possible links"))!.split("\n").slice(1);
    expect(leads).toEqual(["stated EF: Orders (boss) -> Employees  C:/repo/m.cs:4", "open   AgentID on tblTrip  C:/repo/b.cs:9  C:/repo/c.cs:2", ""]);
    expect(rev.count).toBe(3); // leads do not block
  });
});

describe("CLI with --code (stub analysis/render, file source)", () => {
  const ROOT = new URL("../../skills/sql-schema-explorer/scripts/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  let dir = "";
  const cli = (args: string[]) => {
    const p = Bun.spawnSync([process.execPath, join(ROOT, "explorer.ts"), ...args], { env: { ...process.env, SQL_SCHEMA_EXPLORER_DEPS: new URL("./fixtures/stub-deps.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), SQL_SCHEMA_EXPLORER_TMP: join(dir, "tmp") } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const out = () => join(dir, "repo", "docs", "db.html");
  const overlayPath = () => join(dir, "repo", "docs", "db.overlay.json");
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sse-code-cli-"));
    mkdirSync(join(dir, "repo", ".sql"), { recursive: true });
    mkdirSync(join(dir, "repo", ".old"), { recursive: true });
    mkdirSync(join(dir, "repo", "docs"), { recursive: true });
    writeFileSync(join(dir, "schema.json"), JSON.stringify(schema()));
    writeFileSync(join(dir, "repo", ".sql", "a.sql"), "SELECT * FROM tblTrip r JOIN tblRider p ON p.riderCode = r.riderCode AND p.Region = r.Region;\nSELECT * FROM tblTrip r JOIN tblRider p ON p.riderCode = r.riderCode AND p.Region = r.Region WHERE r.status = 1;");
    writeFileSync(join(dir, "repo", ".old", "old.sql"), "SELECT * FROM tblTrip r JOIN Statuss s ON s.id = r.status");
    writeFileSync(join(dir, "repo", "appsettings.json"), '{"ConnectionStrings":{"x":"Password=secret"}}');
    writeFileSync(join(dir, "repo", ".env"), "PASSWORD=secret");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("prepare --code scans, stores source.code relative to the overlay, keeps paths out of the page", () => {
    const p = cli(["prepare", "--out", out(), "--source", join(dir, "schema.json"), "--code", join(dir, "repo"), "--code-exclude", ".old/**"]);
    expect(p.err).toBe("");
    expect(p.out).toContain("## From code");
    expect(p.out).toContain("files per directory: ../.sql 1");
    const overlay = JSON.parse(readFileSync(overlayPath(), "utf8"));
    expect(overlay.source.code).toEqual([{ path: "..", exclude: [".old/**"] }]);
    const work = /work dir: (.+)/.exec(p.out)![1]!.trim();
    const scan = JSON.parse(readFileSync(join(work, "code.json"), "utf8"));
    expect(scan.joins[0].sites[0].path).toContain("a.sql");
    expect(JSON.stringify(scan)).not.toContain("old.sql");
    const b = cli(["build", "--out", out()]);
    expect(b.err).toBe("");
    expect(b.out).toMatch(/refs: fk 1, confirmed 0, code 1, inferred \d+; composite 2/);
    const html = readFileSync(out(), "utf8");
    expect(html).not.toContain("a.sql");
    expect(html).not.toContain("secret");
    expect(html).not.toContain('"code":[');
  });

  test("build from the embedded evidence (no work dir) is byte-identical; a stale work dir falls back with a note", () => {
    const html = readFileSync(out(), "utf8");
    const work = join(dir, "tmp", "sql-schema-explorer");
    rmSync(work, { recursive: true, force: true });
    expect(cli(["build", "--out", out()]).code).toBe(0);
    expect(readFileSync(out(), "utf8")).toBe(html);
    const p = cli(["prepare", "--out", out()]);
    expect(p.err).toBe("");
    const w = /work dir: (.+)/.exec(p.out)![1]!.trim();
    const meta = JSON.parse(readFileSync(join(w, "meta.json"), "utf8"));
    writeFileSync(join(w, "meta.json"), JSON.stringify({ ...meta, baseCodeFingerprint: "x", codeFingerprint: "y" }));
    writeFileSync(join(w, "evidence.json"), JSON.stringify({ codeJoins: [], discriminators: {} }));
    const b = cli(["build", "--out", out()]);
    expect(b.out).toContain("work dir code evidence is stale");
    expect(b.out).toMatch(/code 1/);
  });

  test("a missing code path keeps the embedded evidence and never scans partially", () => {
    const overlay = JSON.parse(readFileSync(overlayPath(), "utf8"));
    overlay.source.code = ["..", "../missing"];
    writeFileSync(overlayPath(), JSON.stringify(overlay, null, 2));
    const p = cli(["prepare", "--out", out()]);
    expect(p.err).toBe("");
    expect(p.out).toContain("code path ../missing not found; kept the code evidence embedded in the page");
    const w = /work dir: (.+)/.exec(p.out)![1]!.trim();
    expect(existsSync(join(w, "code.json"))).toBe(false);
    expect(cli(["build", "--out", out()]).out).toMatch(/code 1/);
  });

  test("a scan that finds no joins keeps the embedded evidence instead of dropping it", () => {
    mkdirSync(join(dir, "empty"), { recursive: true });
    const overlay = JSON.parse(readFileSync(overlayPath(), "utf8"));
    overlay.source.code = ["../../empty"];
    writeFileSync(overlayPath(), JSON.stringify(overlay, null, 2));
    const p = cli(["prepare", "--out", out()]);
    expect(p.err).toBe("");
    expect(p.out).toContain("found no joins (0 files) but the page has 1 from the last build; kept them");
    expect(p.out).toMatch(/code 1/);
    expect(cli(["build", "--out", out()]).out).toMatch(/code 1/);
  });
});
