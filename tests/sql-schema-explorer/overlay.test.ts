import { describe, expect, test } from "bun:test";
import type { JoinSpec, Overlay } from "../../skills/sql-schema-explorer/scripts/lib/types.ts";
import { readFileSync } from "node:fs";
import { canonicalize, Catalog, checkOverlay, draftOverlay, formatOverlay, globError, globMatch, isCatchAll, joinRuleWarnings, membership, refreshOverlay, removedDecisions, ruleMatch, shapeErrors } from "../../skills/sql-schema-explorer/scripts/lib/overlay.ts";
import { analyze as realAnalyze } from "../../skills/sql-schema-explorer/scripts/lib/analyze.ts";
import { parseJson } from "../../skills/sql-schema-explorer/scripts/lib/json.ts";
import { analyze } from "./fixtures/stub-deps.ts";
import { mini, table } from "./fixtures/mini.ts";

const base = (): Overlay => ({
  version: 1,
  title: "T",
  source: { dialect: "mssql", server: "SQL1.example.org", database: "db1" },
  temporary: ["temp_*"],
  areas: { Albums: ["Albums", "Album_*"], Photos: ["Photos", "Employees", "Tasks"] },
});
const cat = new Catalog(mini());
const errorsOf = (o: Overlay, dup: string[] = []) => checkOverlay(cat, o, dup).errors;
const warningsOf = (o: Overlay) => checkOverlay(cat, o).warnings;

describe("globs", () => {
  test("segment rule: * only at segment start or end", () => {
    expect(globError("Album_*")).toBeNull();
    expect(globError("*_bak")).toBeNull();
    expect(globError("*mid*")).toBeNull();
    expect(globError("Visitor_*.created_by")).toBeNull();
    expect(globError("Pub*lic")).toMatch(/only at the start or end/);
    expect(globError("a..b")).toMatch(/empty name segment/);
  });
  test("matching is per segment and case-insensitive on CI catalogs", () => {
    expect(globMatch("album_*", "Album_Photo", false)).toBe(true);
    expect(globMatch("album_*", "Album_Photo", true)).toBe(false);
    expect(globMatch("Album_*", "sales.Album_Photo", false)).toBe(false);
    expect(ruleMatch("Visitor_*.created_by", "Visitor_Likes.created_by", false)).toBe(true);
    expect(ruleMatch("*.created_by", "Visitor_Likes.created_by", false)).toBe(true);
    expect(ruleMatch("*.created_by", "Visitor_Likes.updated_by", false)).toBe(false);
  });
});

describe("membership precedence: exclude > temporary > explicit > glob", () => {
  test("valid base overlay", () => {
    const c = checkOverlay(cat, base());
    expect(c.errors).toEqual([]);
    expect(c.membership.areas).toEqual([{ name: "Albums", tables: ["Albums", "Album_Photo"] }, { name: "Photos", tables: ["Photos", "Employees", "Tasks"] }]);
    expect(c.membership.views).toEqual(["vPhotos"]);
    expect(c.membership.temporaryTables).toEqual(["temp_x"]);
  });
  test("explicit name beats glob; exclude glob beats explicit (warning); temporary beats explicit (warning)", () => {
    const o = base();
    o.areas = { Albums: ["Albums", "Album_*"], Photos: ["Photos", "Employees", "Tasks", "Album_Photo", "temp_x"] };
    o.exclude = ["Emp*"];
    const c = checkOverlay(cat, o);
    expect(c.errors).toEqual([]);
    expect(c.membership.areaOf.get("Album_Photo")).toBe("Photos");
    expect(c.membership.excluded.has("Employees")).toBe(true);
    expect(c.warnings.join("\n")).toContain("Employees is excluded by \"Emp*\"");
    expect(c.warnings.join("\n")).toContain("temp_x matches temporary");
  });
  test("exclude wins over an area glob without error", () => {
    const o = base();
    o.exclude = ["Album_Photo"];
    const m = membership(cat, o);
    expect(m.errors).toEqual([]);
    expect(m.areas[0]!.tables).toEqual(["Albums"]);
  });
  test("views go to the automatic area unless listed or include.views is false", () => {
    const o = base();
    o.areas["Photos"]!.push("vPhotos");
    expect(membership(cat, o).views).toEqual([]);
    o.include = { views: false };
    const c = checkOverlay(cat, o);
    expect(c.membership.views).toEqual([]);
    expect(c.warnings.join()).toContain("view vPhotos omitted");
  });
  test("globs never match views", () => {
    const o = base();
    o.areas["Photos"] = ["Photos", "Employees", "Tasks", "v*"];
    const c = checkOverlay(cat, o);
    expect(c.membership.views).toEqual(["vPhotos"]);
    expect(c.warnings.join()).toContain('glob "v*" matches nothing');
  });
});

describe("validation errors (each once)", () => {
  const cases: [string, (o: Overlay) => void, RegExp][] = [
    ["unknown table in area", (o) => o.areas["Photos"]!.push("Phtos"), /areas.Photos: unknown table Phtos \(did you mean Photos\?\)/],
    ["table in no area", (o) => { o.areas["Photos"] = ["Photos", "Tasks"]; }, /table Employees is not in any area/],
    ["table in two areas", (o) => o.areas["Albums"]!.push("Photos"), /Photos is listed in more than one area/],
    ["explicit name in exclude and area", (o) => { o.exclude = ["Employees"]; }, /Employees is both in exclude and in areas.Photos/],
    ["ambiguous glob", (o) => { o.areas["Other"] = ["*_Photo"]; }, /Album_Photo matches several area globs/],
    ["duplicate area name (case)", (o) => { o.areas["albums"] = ["Albums"]; }, /duplicate area name albums|Albums is listed in more than one area/],
    ["empty area", (o) => { o.areas["Empty"] = []; }, /area Empty is empty/],
    ["reserved area name", (o) => { o.areas["Views"] = ["vPhotos"]; }, /reserved/],
    ["bad glob syntax", (o) => o.areas["Albums"]!.push("Tr*ck"), /only at the start or end/],
    ["unknown description table", (o) => { o.tables = { Nope: "x" }; }, /tables: unknown table Nope/],
    ["newline in description", (o) => { o.tables = { Photos: "a\nb" }; }, /description contains a newline/],
    ["unknown note column", (o) => { o.notes = { "Photos.nme": "x" }; }, /notes: unknown column Photos.nme \(did you mean Photos.name\?\)/],
    ["newline in note", (o) => { o.notes = { "Photos.name": "a\r\nb" }; }, /note contains a newline/],
    ["unknown join key", (o) => { o.joins = { "Photos.zzz": null }; }, /joins: unknown column Photos.zzz/],
    ["unknown join target", (o) => { o.joins = { "Photos.name": { to: ["Nope.id"] } }; }, /joins.Photos.name.to: unknown column Nope.id/],
    ["polymorphic without by", (o) => { o.joins = { "Tasks.object_id": { to: ["Photos.id", "Albums.id"] } }; }, /needs "by"/],
    ["by not a column", (o) => { o.joins = { "Tasks.object_id": { to: ["Photos.id"], by: "kind" } }; }, /by: kind is not a column of Tasks/],
    ["when target not in to", (o) => { o.joins = { "Tasks.object_id": { to: ["Photos.id", "Albums.id"], by: "object_type", when: { "Employees.id": "e" } } }; }, /when: Employees.id is not in "to"/],
    ["when string with several targets", (o) => { o.joins = { "Tasks.object_id": { to: ["Photos.id", "Albums.id"], by: "object_type", when: "photo" } }; }, /string value needs exactly one target/],
    ["empty join to", (o) => { o.joins = { "Tasks.owner": { to: [] } }; }, /must list at least one/],
    ["joinRule bad match", (o) => { o.joinRules = [{ match: "created_by", to: null }]; }, /must be <tableGlob>.<columnGlob>/],
    ["joinRule unknown target", (o) => { o.joinRules = [{ match: "*.created_by", to: "Employes.id" }]; }, /joinRules\[0\].to: unknown column Employes.id/],
    ["map node unknown", (o) => { o.map = { rows: [["Nope"]] }; }, /map.rows\[0\]: unknown table Nope/],
    ["map node excluded", (o) => { o.exclude = ["temp_x"]; o.map = { rows: [["temp_x"]] }; }, /map.rows\[0\]: temp_x is excluded/],
    ["map node twice", (o) => { o.map = { rows: [["Photos"], ["Photos"]] }; }, /appears more than once/],
    ["map label unknown", (o) => { o.map = { rows: [["Photos"]], labels: { "Photos.x": "y" } }; }, /map.labels: unknown column Photos.x/],
    ["map hide unknown", (o) => { o.map = { rows: [["Photos"]], hide: ["Photos.x"] }; }, /map.hide: unknown column Photos.x/],
    ["unknown temporary name", (o) => { o.temporary = ["tmp_nope"]; }, /temporary: unknown table tmp_nope/],
  ];
  for (const [name, mutate, pattern] of cases) test(name, () => {
    const o = structuredClone(base());
    mutate(o);
    const errors = errorsOf(o);
    expect(errors.some((e) => pattern.test(e))).toBe(true);
  });
  test("duplicate keys from the parser", () => {
    const { value, duplicates } = parseJson('{"version":1,"title":"T","source":{"dialect":"mssql","server":null,"database":"db1"},"temporary":["temp_*"],"areas":{"A":["Albums","Album_*"],"A":["Photos","Employees","Tasks","Albums","Album_Photo"]}}');
    expect(errorsOf(value as Overlay, duplicates)).toContain("duplicate area name A");
  });
  test("shape errors", () => {
    expect(shapeErrors({ version: 2, title: "", source: { dialect: "oracle" }, areas: [], bogus: 1 }).join("\n")).toMatch(/bogus: unknown field[\s\S]*version: must be 1[\s\S]*title[\s\S]*source.dialect[\s\S]*areas: required/);
    expect(errorsOf({ ...base(), joins: { "Tasks.owner": { to: ["Employees.id"], extra: 1 } as unknown as JoinSpec } })).toContain("joins.Tasks.owner.extra: unknown field");
  });
});

describe("validation warnings", () => {
  test("glob matching nothing, 1-table area, Other area, > 12 areas, map size", () => {
    const o = base();
    o.areas = { Albums: ["Albums", "Album_*", "Zed_*"], Other: ["Photos"], People: ["Employees", "Tasks"] };
    o.map = { rows: [["Albums"], ["Photos"], ["Employees"], ["Tasks"]] };
    const w = warningsOf(o).join("\n");
    expect(w).toContain('glob "Zed_*" matches nothing');
    expect(w).toContain("area Other has only 1 table");
    expect(w).toContain("area Other is present");
    expect(w).toContain("map has 4 rows");
    expect(warningsOf({ ...base(), map: { rows: [["Albums", "Album_Photo", "Photos", "Employees", "Tasks", "vPhotos", "temp_x"]] } }).join()).toContain("has 7 tables");
  });
  test("more than 12 areas", () => {
    const names = Array.from({ length: 13 }, (_, i) => `T${i}`);
    const c = new Catalog(mini(names.map((n) => table(n, ["id"]))));
    const o: Overlay = { ...base(), temporary: [], areas: Object.fromEntries(names.map((n) => [`A${n}`, [n]])) };
    expect(checkOverlay(c, o).warnings).toContain("13 areas; consider merging to 12 or fewer");
  });
});

describe("canonicalize", () => {
  test("rewrites names to catalog case and reports them", () => {
    const o = base();
    o.areas = { Albums: ["ALBUMS", "album_*"], Photos: ["photos", "employees", "tasks"] };
    o.notes = { "photos.NAME": "n" };
    o.joins = { "tasks.OBJECT_ID": { to: ["photos.ID"], by: "OBJECT_TYPE", when: { "PHOTOS.id": "photo" } } };
    o.map = { rows: [["photos"]], labels: { "TASKS.object_id": "x" } };
    const { overlay, changed } = canonicalize(cat, o);
    expect(overlay.areas).toEqual({ Albums: ["Albums", "album_*"], Photos: ["Photos", "Employees", "Tasks"] });
    expect(overlay.notes).toEqual({ "Photos.name": "n" });
    expect(overlay.joins).toEqual({ "Tasks.object_id": { to: ["Photos.id"], by: "object_type", when: { "Photos.id": "photo" } } });
    expect(overlay.map).toEqual({ rows: [["Photos"]], labels: { "Tasks.object_id": "x" } });
    expect(changed.length).toBeGreaterThan(5);
    expect(checkOverlay(cat, overlay).errors).toEqual([]);
  });
});

describe("draft", () => {
  test("pre-fills areas, temporary, link descriptions, map; never joins", () => {
    const s = mini();
    const proposals = analyze(s, { ignore: new Set() });
    const a = analyze(s, { ignore: new Set(proposals.temporary.flatMap((t) => t.tables)) });
    const o = draftOverlay(s, proposals, a, { title: "db1 database schema", source: { dialect: "mssql", server: "h", database: "db1" } });
    expect(o.temporary).toEqual(["temp_*"]);
    expect(o.joins).toBeUndefined();
    expect(o.joinRules).toBeUndefined();
    expect(o.tables).toEqual({ Album_Photo: "Links Album_Photo." });
    expect(Object.values(o.areas).flat().sort()).toEqual(["Album_Photo", "Albums", "Employees", "Photos", "Tasks"]);
    expect(o.map?.rows.length).toBe(1);
    expect(checkOverlay(new Catalog(s), o).errors).toEqual([]);
    const reparsed = parseJson(formatOverlay(o));
    expect(reparsed.value).toEqual(JSON.parse(JSON.stringify(o)));
  });
});

describe("refresh", () => {
  const overlay = (): Overlay => ({
    ...base(),
    tables: { Photos: "Content.", Gone: "x" },
    notes: { "Photos.name": "Title", "Photos.old_col": "x" },
    joins: { "Tasks.object_id": { to: ["Photos.id", "Gone.id"], by: "object_type", when: { "Photos.id": "photo", "Gone.id": "gone" } }, "Gone.a": null, "Photos.created_by": null },
    joinRules: [{ match: "*.owner", to: "Gone.id" }, { match: "*.created_by", to: null }],
    areas: { Albums: ["Albums", "Album_*"], Photos: ["Photos", "Employees", "Tasks"], Legacy: ["Gone"] },
    map: { rows: [["Albums", "Gone", "Photos"], ["Gone"]], labels: { "Gone.a": "x" }, hide: ["Gone.b"] },
  });
  const run = (tables = mini().tables) => {
    const s = mini(tables);
    const c = new Catalog(s);
    return refreshOverlay(c, overlay(), analyze(s, { ignore: new Set(["temp_x"]) }));
  };
  test("prunes removed tables/columns everywhere and reports broken refs", () => {
    const r = run();
    expect(r.overlay.areas["Legacy"]).toBeUndefined();
    expect(r.changes).toContain("removed area Legacy (emptied by pruning)");
    expect(r.overlay.tables).toEqual({ Photos: "Content." });
    expect(r.overlay.notes).toEqual({ "Photos.name": "Title" });
    expect(r.overlay.joins).toEqual({ "Tasks.object_id": { to: ["Photos.id"], by: "object_type", when: { "Photos.id": "photo" } }, "Photos.created_by": null });
    expect(r.overlay.joinRules).toEqual([{ match: "*.created_by", to: null }]);
    expect(r.overlay.map).toEqual({ rows: [["Albums", "Photos"]], labels: {}, hide: [] });
    expect(r.broken.join("\n")).toMatch(/join Tasks.object_id: target Gone.id no longer exists[\s\S]*joinRule "\*.owner"[\s\S]*map row 1 lost Gone/);
    expect(checkOverlay(new Catalog(mini()), r.overlay).errors).toEqual([]);
  });
  test("glob picks up a new table; other new tables go to the neighbour area, else Other", () => {
    const tables = [...mini().tables, table("Album_Site", ["album", "site"]), table("Photos_Extra", ["photo", "x"]), table("Zebra", ["id", "q"])];
    const r = run(tables);
    expect(r.overlay.areas["Albums"]).toEqual(["Albums", "Album_*"]);
    expect(r.appended.map((a) => [a.table, a.area])).toEqual([["Photos_Extra", "Photos"], ["Zebra", "Other"]]);
    expect(r.overlay.areas["Other"]).toEqual(["Zebra"]);
    expect(r.overlay.tables?.["Photos_Extra"]).toBe("Links Photos_Extra.");
    expect(checkOverlay(new Catalog(mini(tables)), r.overlay).errors).toEqual([]);
  });
  test("new tables matching a temporary proposal add the pattern", () => {
    const tables = mini().tables.filter((t) => t.name !== "temp_x").concat(table("temp_y", ["a"]));
    const s = mini(tables);
    const o = overlay();
    delete o.temporary;
    const r = refreshOverlay(new Catalog(s), o, analyze(s, { ignore: new Set() }));
    expect(r.overlay.temporary).toEqual(["temp_*"]);
    expect(r.addedTemporary).toEqual([{ pattern: "temp_*", tables: ["temp_y"] }]);
  });
});

describe("catch-all rejection rule warning", () => {
  const s = mini();
  const c = new Catalog(s);
  const a = analyze(s, { ignore: new Set(["temp_x"]) });
  const withRules = (joinRules: Overlay["joinRules"], joins?: Overlay["joins"]): Overlay => ({ ...base(), joinRules, joins });
  test("fires on *.* with the count of rejected guesses", () => {
    expect(joinRuleWarnings(c, withRules([{ match: "*.*", to: null }]), a)).toEqual([
      'joinRules[0] "*.*" with to: null rejects 5 of 5 script join guesses (it matches every column), so most inferred references are hidden; reject specific columns in joins ("Table.column": null) or narrow the glob to the tables or columns that are wrong',
    ]);
    expect(joinRuleWarnings(c, withRules([{ match: "*.created_by", to: "Employees.id" }, { match: "*.*", to: null }]), a)[0]).toContain('joinRules[1] "*.*" with to: null rejects 3 of 5');
    expect(isCatchAll("*.*.*")).toBe(true);
    expect(isCatchAll("*_*.*")).toBe(false);
  });
  test("fires when a narrower rule rejects more than half of the guesses", () => {
    expect(joinRuleWarnings(c, withRules([{ match: "Album*.*", to: null }]), a)[0]).toContain('joinRules[0] "Album*.*" with to: null rejects 3 of 5 script join guesses, so');
    expect(joinRuleWarnings(c, withRules([{ match: "Album*.*", to: null }], { "Album_Photo.album": { to: ["Albums.id"] } }), a)).toEqual([]);
    expect(joinRuleWarnings(c, withRules([{ match: "*.created_by", to: null }]), a)).toEqual([]);
  });
  test("does not fire on the MUSEUM overlay rules against museumdb", () => {
    const museumdb = JSON.parse(readFileSync(new URL("./fixtures/museum.schema.json", import.meta.url), "utf8"));
    const ec = new Catalog(museumdb);
    const museum: Overlay = {
      ...base(),
      temporary: ["Import_*", "OldDonorNames", "temp_*", "LegacyAccessionMapping"],
      joinRules: ["locked_by", "created_by", "AddedBy", "owner", "owner_id", "updated_by"].map((c) => ({ match: `*.${c}`, to: "Employees.Id" })),
      joins: Object.fromEntries(["RenderQueue.created_by", "Visitor_Favorites.created_by", "Visitor_Ratings.created_by", "VisitorFeedback.created_by", "Task_Status.category"].map((k) => [k, null])),
    };
    const ignore = new Set(["Import_Artifacts", "Import_Images", "OldDonorNames", "temp_LabelRewrite", "temp_loanBackfill", "LegacyAccessionMapping"]);
    const ea = realAnalyze(museumdb, { ignore });
    expect(ea.joins.length).toBeGreaterThan(50);
    expect(joinRuleWarnings(ec, museum, ea)).toEqual([]);
    expect(joinRuleWarnings(ec, { ...museum, joinRules: [{ match: "Visitor_*.created_by", to: null }] }, ea)).toEqual([]);
  });
});

describe("aggregate rejection warning", () => {
  const s = mini();
  const c = new Catalog(s);
  const a = analyze(s, { ignore: new Set(["temp_x"]) });
  const o = (joinRules: Overlay["joinRules"], joins?: Overlay["joins"]): Overlay => ({ ...base(), joinRules, joins });
  test("fires once when narrow null rules together reject more than half; per-rule stays silent", () => {
    expect(joinRuleWarnings(c, o([{ match: "Album_Photo.*", to: null }, { match: "*.created_by", to: null }, { match: "Nope.*", to: null }]), a)).toEqual([
      'joinRules with to: null together reject 4 of 5 script join guesses (2 rules; top: "Album_Photo.*" 2, "*.created_by" 2), so most inferred references are hidden; reject specific columns in joins ("Table.column": null) or narrow the glob to the tables or columns that are wrong',
    ]);
  });
  test("does not fire at half or below; joins keys and FK columns leave the pool", () => {
    expect(joinRuleWarnings(c, o([{ match: "Album_Photo.album", to: null }, { match: "Albums.created_by", to: null }]), a)).toEqual([]);
    expect(joinRuleWarnings(c, o([{ match: "Album_Photo.*", to: null }, { match: "*.created_by", to: null }], { "Photos.created_by": { to: ["Employees.id"] }, "Albums.created_by": { to: ["Employees.id"] }, "Album_Photo.photo": null }), a)).toEqual([]);
    const fk = mini();
    fk.tables.find((t) => t.name === "Album_Photo")!.foreignKeys.push({ columns: ["photo"], table: "Photos", refColumns: ["id"] });
    expect(joinRuleWarnings(new Catalog(fk), o([{ match: "Album_Photo.*", to: null }, { match: "*.created_by", to: null }]), analyze(fk, { ignore: new Set(["temp_x"]) }))[0]).toContain("together reject 3 of 4 script join guesses");
  });
});

describe("decisions removed since last build", () => {
  const prev = (): Overlay => ({
    ...base(),
    exclude: ["Gone_*", "Emp*"],
    temporary: ["temp_*"],
    areas: { Albums: ["Albums", "Album_*"], Photos: ["Photos", "Employees", "Tasks"], Old: ["Gone"] },
    tables: { Photos: "Content.", vPhotos: "View of photos.", Gone: "x" },
    notes: { "Photos.name": "Title", "Gone.a": "x" },
    joins: { "Tasks.object_id": { to: ["Photos.id"], by: "object_type" }, "Photos.created_by": null, "Gone.a": null },
    joinRules: [{ match: "*.created_by", to: "Employees.id" }, { match: "Gone.*", to: null }],
    map: { rows: [["Albums", "Photos"], ["Gone"]] },
  });
  test("reports lost decisions for objects that still exist, silently skips removed objects", () => {
    const now: Overlay = { ...base(), temporary: [], areas: { Albums: ["Albums", "Album_*"], Everything: ["Photos", "Employees", "Tasks"] }, tables: { Photos: "Content (edited)." }, map: { rows: [["Albums"]] } };
    expect(removedDecisions(cat, prev(), now)).toEqual([
      "description of vPhotos",
      "note on Photos.name",
      "join Tasks.object_id -> Photos.id",
      "join rejection Photos.created_by: null",
      'joinRule "*.created_by" -> Employees.id',
      "area Photos (removed or renamed; had 3 existing tables)",
      'temporary "temp_*"',
      'exclude "Emp*"',
      "map node Photos",
    ]);
  });
  test("an unchanged or case-only different overlay reports nothing; dropping all map rows is one line", () => {
    expect(removedDecisions(cat, prev(), prev())).toEqual([]);
    expect(removedDecisions(cat, { ...prev(), joins: { ...prev().joins, "Photos.name": { to: ["Gone.id"] } } }, prev())).toEqual([]);
    const lower = structuredClone(prev());
    lower.tables = { photos: "Content.", VPHOTOS: "v" };
    expect(removedDecisions(cat, prev(), lower).some((r) => r.startsWith("description"))).toBe(false);
    const nomap = { ...prev(), map: undefined };
    expect(removedDecisions(cat, prev(), nomap)).toEqual(["map rows (2 rows removed)"]);
    expect(removedDecisions(cat, prev(), { ...prev(), areas: { ...prev().areas, Photos: [] } })).toEqual(["area Photos (emptied; had 3 existing tables)"]);
  });
});
