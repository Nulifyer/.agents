import { describe, expect, test } from "bun:test";
import type { Overlay, Provenance } from "../../skills/sql-schema-explorer/scripts/lib/types.ts";
import { Catalog, checkOverlay } from "../../skills/sql-schema-explorer/scripts/lib/overlay.ts";
import { resolve } from "../../skills/sql-schema-explorer/scripts/lib/resolve.ts";
import { typeFamily } from "../../skills/sql-schema-explorer/scripts/lib/type-family.ts";
import { estimateTokens } from "../../lib/tokens.ts";
import { buildReview, drift, renameCandidates, STDOUT_BUDGET } from "../../skills/sql-schema-explorer/scripts/lib/review.ts";
import { boundaryErrors, extractPayload, htmlErrors, integrityErrors, verify } from "../../skills/sql-schema-explorer/scripts/lib/verify.ts";
import { fingerprint } from "../../skills/sql-schema-explorer/scripts/lib/fingerprint.ts";
import * as stub from "./fixtures/stub-deps.ts";
import { mini, table } from "./fixtures/mini.ts";

const generated: Provenance = { dialect: "mssql", server: "SQL1.example.org", database: "db1", user: "tester", at: "2026-12-08T00:00:00.000Z" };
const base = (): Overlay => ({
  version: 1,
  title: "T",
  source: { dialect: "mssql", server: "SQL1.example.org", database: "db1" },
  temporary: ["temp_*"],
  areas: { Albums: ["Albums", "Album_*"], Photos: ["Photos", "Employees", "Tasks"] },
  map: { rows: [["Albums", "Album_Photo", "Photos"]] },
});
const schemaWithFk = () => {
  const s = mini();
  s.tables.find((t) => t.name === "Album_Photo")!.foreignKeys.push({ columns: ["photo"], table: "Photos", refColumns: ["id"] });
  return s;
};
const run = (o: Overlay, s = schemaWithFk()) => {
  const check = checkOverlay(new Catalog(s), o);
  const analysis = stub.analyze(s, { ignore: new Set(["temp_x"]) });
  return { check, analysis, r: resolve(s, o, analysis, generated, check, stub) };
};
const refOf = (r: ReturnType<typeof run>["r"], from: string) => r.payload.refs.find((x) => x.from.join(".") === from);

describe("resolve", () => {
  test("areas include automatic Views and Temporary data at the end; descriptions and notes", () => {
    const o = base();
    o.tables = { Photos: "Content items." };
    o.notes = { "Photos.name": "Title" };
    const { r } = run(o);
    expect(r.payload.areas).toEqual([
      { name: "Albums", tables: ["Albums", "Album_Photo"] },
      { name: "Photos", tables: ["Photos", "Employees", "Tasks"] },
      { name: "Views", tables: ["vPhotos"], auto: "views" },
      { name: "Temporary data", tables: ["temp_x"], auto: "temporary" },
    ]);
    const photos = r.payload.tables.find((t) => t.name === "Photos")!;
    expect(photos.description).toBe("Content items.");
    expect(photos.columns[1]).toEqual(["name", "nvarchar(50)", 1, "Title"]);
    expect(photos.pk).toEqual(["id"]);
    expect(r.payload.tables.find((t) => t.name === "temp_x")!.temporary).toBe(true);
    expect(r.payload.counts).toEqual({ tables: 7, columns: r.payload.tables.reduce((n, t) => n + t.columns.length, 0) });
    expect(r.payload.fingerprint).toBe(fingerprint(schemaWithFk()));
    expect(r.payload.generated).toEqual(generated);
  });
  test("precedence fk > joins key > joinRules > guess, with kinds", () => {
    const o = base();
    o.joins = { "Album_Photo.photo": { to: ["Employees.id"] }, "Album_Photo.album": { to: ["Albums.id"] }, "Photos.created_by": null };
    o.joinRules = [{ match: "*.created_by", to: "Employees.id" }, { match: "Albums.created_by", to: null }];
    const { r } = run(o);
    expect(refOf(r, "Album_Photo.photo")).toEqual({ from: ["Album_Photo", "photo"], to: [["Photos", "id"]], kind: "fk" });
    expect(r.warnings.join()).toContain("joins.Album_Photo.photo contradicts the declared foreign key");
    expect(refOf(r, "Album_Photo.album")?.kind).toBe("confirmed");
    expect(refOf(r, "Photos.created_by")).toBeUndefined();
    expect(r.rejected).toContain("Photos.created_by");
    expect(refOf(r, "Albums.created_by")).toEqual({ from: ["Albums", "created_by"], to: [["Employees", "id"]], kind: "confirmed" });
  });
  test("guesses: high/medium inferred, low pending, polymorphic pending until confirmed", () => {
    const { r } = run(base());
    expect(refOf(r, "Album_Photo.album")?.kind).toBe("inferred");
    expect(refOf(r, "Albums.created_by")?.kind).toBe("inferred");
    expect(refOf(r, "Photos.maybe_album")).toBeUndefined();
    expect(r.pending.map((p) => [p.column, p.reason])).toEqual([["Photos.maybe_album", "low"], ["Tasks.object_id", "polymorphic"]]);
    expect(r.inferred.find((i) => i.column === "Albums.created_by")?.rule).toBe("audit");
  });
  test("polymorphic join with when map and string when", () => {
    const o = base();
    o.joins = { "Tasks.object_id": { to: ["Photos.ID", "Albums.id"], by: "OBJECT_TYPE", when: { "photos.id": "photo", "Albums.id": "album" } }, "Tasks.owner": { to: ["Employees.id"], by: "object_type", when: "emp" } };
    const { r } = run(o);
    expect(refOf(r, "Tasks.object_id")).toEqual({ from: ["Tasks", "object_id"], to: [["Photos", "id"], ["Albums", "id"]], kind: "confirmed", poly: true, by: "object_type", when: { "Photos.id": "photo", "Albums.id": "album" } });
    expect(refOf(r, "Tasks.owner")).toEqual({ from: ["Tasks", "owner"], to: [["Employees", "id"]], kind: "confirmed", poly: true, by: "object_type", when: { "Employees.id": "emp" } });
    expect(r.warnings).toContain("join Tasks.owner -> Employees.id: type nvarchar(50) does not match int");
    expect(r.warnings.join()).not.toContain("join Tasks.object_id");
  });
  test("type-family mismatch warning, map node without edge, entity without description", () => {
    const o = base();
    o.joins = { "Photos.name": { to: ["Albums.id"] } };
    o.map = { rows: [["Albums", "Tasks"]] };
    const { r } = run(o);
    expect(r.warnings).toContain("join Photos.name -> Albums.id: type nvarchar(50) does not match int");
    expect(r.warnings).toContain("map node Tasks has no join to another map node");
    expect(r.warnings).toContain("entity table Photos has no description");
  });
  test("excluded targets are dropped; exclude edits do not change the fingerprint", () => {
    const o = base();
    o.exclude = ["Employees"];
    o.areas["Photos"] = ["Photos", "Tasks"];
    const { r } = run(o);
    expect(r.payload.tables.some((t) => t.name === "Employees")).toBe(false);
    expect(refOf(r, "Albums.created_by")).toBeUndefined();
    expect(r.payload.snapshot.tables.some((t) => t.name === "Employees")).toBe(true);
    expect(r.payload.fingerprint).toBe(run(base()).r.payload.fingerprint);
  });
  test("view columns get no script guesses", () => {
    const s = schemaWithFk();
    const check = checkOverlay(new Catalog(s), base());
    const analysis = stub.analyze(s, { ignore: new Set(["temp_x"]) });
    analysis.joins.push({ from: "vPhotos.name", to: ["Photos.id"], tier: "high", rule: "name", evidence: ["name"] });
    analysis.polymorphic.push({ column: "vPhotos.id", by: null });
    const r = resolve(s, base(), analysis, generated, check, stub);
    expect(r.payload.refs.some((x) => x.from[0] === "vPhotos")).toBe(false);
    expect(r.pending.some((p) => p.column.startsWith("vPhotos."))).toBe(false);
  });
  test("type families", () => {
    expect(typeFamily("nvarchar(50)")).toBe("string");
    expect(typeFamily("bigint")).toBe("numeric");
    expect(typeFamily("int(10) unsigned")).toBe("numeric");
    expect(typeFamily("mediumint")).toBe("numeric");
    expect(typeFamily("enum('a','b')")).toBe("string");
    expect(typeFamily("uniqueidentifier")).toBe("uuid");
    expect(typeFamily("datetime2(3)")).toBe("datetime2");
    for (const t of ["float", "money", "double precision", "boolean", "Int32", "int?", "NUMBER(10)"]) expect(typeFamily(t)).toBe("numeric");
    for (const t of ["interval", "point", "varbit", "int[]", "text[]"]) expect(typeFamily(t)).toBe(t);
  });
});

describe("review", () => {
  test("fresh sheet lists every judgment item and counts them", () => {
    const { check, analysis, r } = run(base());
    const rev = buildReview({ mode: "fresh", schema: schemaWithFk(), previous: null, overlay: base(), analysis, check, resolved: r, reviewPath: "review.md" });
    expect(rev.full).toContain("## Areas");
    expect(rev.full).toContain("m: Album_Photo");
    expect(rev.full).toContain("poly  Tasks.object_id by object_type");
    expect(rev.full).toContain("low   Photos.maybe_album -> Albums.id (last-word)");
    expect(rev.full).toMatch(/audit created_by -> Employees.id on 2 tables: Albums Photos/);
    expect(rev.full).toContain("## Descriptions needed");
    expect(rev.full).toContain("## Map rows");
    expect(rev.count).toBeGreaterThan(5);
    expect(rev.stdout).toBe(rev.full);
  });
  test("a catch-all rejection rule is shown in the joins section, not under Warnings", () => {
    const o = { ...base(), joinRules: [{ match: "*.*", to: null }] };
    const { check, analysis, r } = run(o);
    expect(r.warnings.some((w) => w.startsWith('joinRules[0] "*.*" with to: null rejects'))).toBe(true);
    const rev = buildReview({ mode: "fresh", schema: schemaWithFk(), previous: null, overlay: o, analysis, check, resolved: r, reviewPath: "review.md" });
    const joins = rev.full.split("## ").find((s) => s.startsWith("Joins to decide"))!;
    expect(joins).toContain('warn  joinRules[0] "*.*" with to: null rejects');
    expect(rev.full.split("## ").find((s) => s.startsWith("Warnings")) ?? "").not.toContain("joinRules[0]");
  });
  test("rejected counts explicit nulls and rejected guesses only, not every column a null rule matches", () => {
    const o = { ...base(), joinRules: [{ match: "*.*", to: null }], joins: { "Photos.name": null } };
    const { r } = run(o);
    // stub guesses on tables: Album_Photo.album, Albums.created_by, Photos.created_by, Photos.maybe_album (+ FK column Album_Photo.photo stays fk)
    expect(r.rejected.sort()).toEqual(["Album_Photo.album", "Albums.created_by", "Photos.created_by", "Photos.maybe_album", "Photos.name"]);
    expect(refOf(r, "Album_Photo.photo")?.kind).toBe("fk");
  });
  test("refresh sheet lists only new items; no items means zero", () => {
    const o = base();
    o.tables = { Photos: "a", Albums: "t", Employees: "e", Tasks: "k" };
    const { check, analysis, r } = run(o);
    const rev = buildReview({ mode: "refresh", schema: schemaWithFk(), previous: schemaWithFk(), overlay: o, analysis, check, resolved: r, reviewPath: "review.md" });
    expect(rev.count).toBe(0);
  });
  test("stdout respects the budget and reports overflow", () => {
    const tables = Array.from({ length: 400 }, (_, i) => table(`Entity${String(i).padStart(3, "0")}`, ["id", ...Array.from({ length: 12 }, (_, j) => `column_number_${j}`)]));
    const s = mini(tables);
    const o: Overlay = { ...base(), temporary: [], map: undefined, areas: { All: ["Entity*"] } };
    const check = checkOverlay(new Catalog(s), o);
    const analysis = stub.analyze(s, { ignore: new Set() });
    const rev = buildReview({ mode: "fresh", schema: s, previous: null, overlay: o, analysis, check, resolved: resolve(s, o, analysis, generated, check, stub), reviewPath: "X/review.md" });
    expect(estimateTokens(rev.stdout)).toBeLessThanOrEqual(STDOUT_BUDGET);
    expect(estimateTokens(rev.stdout)).toBeGreaterThan(STDOUT_BUDGET - 100);
    expect(rev.stdout).toMatch(/\+\d+ more items \(\d+ lines\) in X\/review.md/);
    expect(rev.full.length).toBeGreaterThan(rev.stdout.length);
    expect(rev.count).toBe(400);
  });
  test("rename candidates: Jaccard >= 0.6, >= 3 columns, one-to-one", () => {
    const prev = mini([table("Old", ["a", "b", "c", "d"]), table("Small", ["a", "b"]), table("Keep", ["id"])]);
    const cur = mini([table("New1", ["a", "b", "c", "e"]), table("New2", ["a", "b", "c", "d"]), table("Small2", ["a", "b"]), table("Keep", ["id"])]);
    expect(renameCandidates(prev, cur)).toEqual([{ removed: "Old", added: "New2", score: 1 }]);
    const d = drift(prev, cur);
    expect(d.addedTables).toEqual(["New1", "New2", "Small2"]);
    expect(d.removedTables).toEqual(["Old", "Small"]);
  });
  test("drift columns and type changes", () => {
    const prev = mini([table("A", ["id", "x", ["y", "int"]])]);
    const cur = mini([table("A", ["id", ["y", "bigint"], "z"])]);
    expect(drift(prev, cur)).toMatchObject({ addedColumns: ["A.z"], removedColumns: ["A.x"], typeChanges: [{ column: "A.y", from: "int null", to: "bigint null" }] });
  });
});

describe("verify", () => {
  const payload = () => run(base()).r.payload;
  test("a stub-rendered page passes and re-renders byte for byte", () => {
    const p = payload();
    const html = stub.render(p);
    expect(verify(html, { expected: p, render: stub.render }).errors).toEqual([]);
    expect(extractPayload(html)?.title).toBe("T");
  });
  test("data boundary rejects module text, row counts, defaults outside columns, unknown keys", () => {
    const p = payload();
    Object.assign(p.snapshot.tables[0]!, { definition: "CREATE VIEW", approxRows: 5 });
    Object.assign(p.tables[0]!, { default: "x" });
    Object.assign(p, { extra: 1 });
    const errors = boundaryErrors(p).join("\n");
    expect(errors).toContain("snapshot.tables[0].definition");
    expect(errors).toContain("snapshot.tables[0].approxRows");
    expect(errors).toContain("tables[0].default");
    expect(errors).toContain("unexpected key extra");
    expect(boundaryErrors(payload())).toEqual([]);
  });
  test("integrity: missing tables, refs, map, counts", () => {
    const p = payload();
    p.areas[0]!.tables.push("Ghost");
    p.refs.push({ from: ["Photos", "nope"], to: [["Ghost", "id"]], kind: "confirmed" });
    p.map.edges.push({ from: "Ghost", to: "Photos", label: "", poly: false, d: "", lx: 0, ly: 0 });
    p.counts.columns++;
    const e = integrityErrors(p).join("\n");
    expect(e).toContain("table Ghost missing");
    expect(e).toContain("ref from Photos.nope does not exist");
    expect(e).toContain("Ghost.id does not exist");
    expect(e).toContain("map edge Ghost -> Photos");
    expect(e).toContain("header counts");
  });
  test("html: slot, external resources, compile errors, theme script first, toggle", () => {
    const html = stub.render(payload());
    expect(htmlErrors(html)).toEqual([]);
    const bad = `${html.replace("<head><script>", '<head><meta charset="utf-8"><link rel="stylesheet" href="https://x/y.css"><script>').replace("const data=", "const data==")}<img src="//cdn/x.png"><style>@import "a.css";b{background:url(https://x)}</style>__DATA__`;
    const e = htmlErrors(bad).join("\n");
    expect(e).toContain("does not compile");
    expect(e).toContain("external reference");
    expect(e).toContain("external url()");
    expect(e).toContain("@import");
    expect(e).toContain("external stylesheet");
    expect(e).toContain("theme script is not the first element");
    expect(e).toContain("__DATA__");
    expect(htmlErrors(html.replace('aria-label="Switch to dark theme"', ""))).toContain("theme toggle button with aria-label not found");
  });
  test("round trip mismatch and a stale or hand-edited render are reported", () => {
    const p = payload();
    const html = stub.render(p);
    const other = { ...p, title: "Other" };
    expect(verify(html, { expected: other }).errors.join()).toContain("JSON round trip");
    let n = 0;
    expect(verify(html, { render: (x) => stub.render(x) + (n++ ? " " : "") }).errors).toEqual([]);
    expect(verify(html, { render: (x) => `${stub.render(x)} ` }).errors.join()).toContain("run build to regenerate it");
  });
});
