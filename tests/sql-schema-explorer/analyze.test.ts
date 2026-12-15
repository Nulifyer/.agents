import { describe, expect, test } from "bun:test";
import { analyze, proposeTemporary } from "../../skills/sql-schema-explorer/scripts/lib/analyze";
import type { Analysis, CodeEvidence, Schema, SchemaTable } from "../../skills/sql-schema-explorer/scripts/lib/types";
import { extractSqlLinqer } from "../../skills/sql-schema-explorer/scripts/lib/code/orm-sqllinqer";
import { loadFixture } from "./helpers/museum-payload";

const fx = await loadFixture();
const truthOf = new Map<string, string>();
for (const [a, names] of Object.entries(fx.areas)) for (const n of names) truthOf.set(n, a);

/** Hand schema with every hand reference declared as a foreign key (polymorphic targets included). */
function withHandForeignKeys(): Schema {
  const s: Schema = structuredClone(fx.schema);
  for (const r of fx.refs) {
    const [t, c] = r.from.split(".");
    const table = s.tables.find((x) => x.name === t)!;
    for (const to of r.to) { const [tt, tc] = to.split("."); table.foreignKeys.push({ columns: [c!], table: tt!, refColumns: [tc!] }); }
  }
  return s;
}

/** Strict agreement: each proposed area maps to the hand area it overlaps most; one proposed area per hand area. */
function strictAgreement(an: Analysis) {
  const best = new Map<string, [string, number]>();
  for (const a of an.areas) {
    const c = new Map<string, number>();
    for (const t of a.tables) c.set(truthOf.get(t.name)!, (c.get(truthOf.get(t.name)!) ?? 0) + 1);
    best.set(a.name, [...c].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]!);
  }
  const claim = new Map<string, [string, number]>();
  for (const [a, [target, n]] of best) if (!claim.has(target) || claim.get(target)![1] < n) claim.set(target, [a, n]);
  let ok = 0;
  for (const a of an.areas) for (const t of a.tables) { const target = best.get(a.name)![0]; if (claim.get(target)![0] === a.name && target === truthOf.get(t.name)) ok++; }
  return ok;
}

const table = (name: string, columns: [string, string][], pk: string[] = []): SchemaTable => ({
  schema: "dbo", name, kind: "table", primaryKey: pk, unique: [], foreignKeys: [],
  columns: columns.map(([n, type]) => (pk.includes(n) ? { name: n, type, nullable: false, pk: true as const } : { name: n, type, nullable: true })),
});
const schemaOf = (tables: SchemaTable[], extra: Partial<Schema> = {}): Schema => ({
  format: "schema-explorer/schema@1", dialect: "mssql", server: null, database: "t", defaultSchema: "dbo", caseSensitive: false,
  tables, moduleJoins: [], discriminators: {}, ...extra,
});

describe("MUSEUM hand fixture floors", () => {
  test("categorization agrees with the hand areas on >= 63 of 84 tables (strict one-to-one)", () => {
    const an = analyze(withHandForeignKeys(), { ignore: new Set() });
    expect(an.areas.flatMap((a) => a.tables).length).toBe(84);
    const ok = strictAgreement(an);
    console.log(`categorization strict agreement ${ok}/84`);
    expect(ok).toBeGreaterThanOrEqual(63);
  });

  test("join guesses from column names reach precision >= 0.93 and recall >= 0.80", () => {
    const an = analyze(fx.schema, { ignore: new Set() });
    const truth = new Set(fx.refs.flatMap((r) => r.to.map((t) => `${r.from}>${t.split(".")[0]}`)));
    const guessed = new Set(an.joins.flatMap((j) => j.to.map((t) => `${j.from}>${t.split(".")[0]}`)));
    const correct = [...guessed].filter((g) => truth.has(g)).length;
    const precision = correct / guessed.size, recall = correct / truth.size;
    console.log(`joins precision ${precision.toFixed(3)} recall ${recall.toFixed(3)} (${correct}/${guessed.size} guessed, ${truth.size} documented)`);
    expect(precision).toBeGreaterThanOrEqual(0.93);
    expect(recall).toBeGreaterThanOrEqual(0.8); // the rest are names that do not say their target (keeper, guide) and polymorphic columns
  });

  test("proposed map nodes cover >= 7 of the 9 hand map nodes", () => {
    const an = analyze(withHandForeignKeys(), { ignore: new Set() });
    const hand = new Set(fx.mapRows.flat());
    const overlap = an.mapRows.flat().filter((n) => hand.has(n)).length;
    console.log(`map overlap ${overlap}/9 rows ${JSON.stringify(an.mapRows)}`);
    expect(overlap).toBeGreaterThanOrEqual(7);
    expect(an.mapRows.length).toBeLessThanOrEqual(3);
    for (const row of an.mapRows) expect(row.length).toBeLessThanOrEqual(6);
  });

  test("polymorphic pairs are flagged with their discriminator column", () => {
    const an = analyze(fx.schema, { ignore: new Set() });
    expect(an.polymorphic.map((p) => `${p.column}/${p.by}`)).toEqual([
      "Approvals.ObjectId/ObjectType", "ChangeLog.object_id/object_type", "Comments.object_id/object_type", "Tasks.object_id/object_type", "VisitorFeedback.object_id/object_type",
    ]);
    expect(an.joins.some((j) => j.from === "Tasks.object_id")).toBe(false);
  });

  test("link-table descriptions follow the table name order", () => {
    const an = analyze(withHandForeignKeys(), { ignore: new Set() });
    expect(an.linkDescriptions["Tour_Exhibit"]).toBe("Links tours to exhibits, in order.");
    expect(an.linkDescriptions["Exhibit_Owner"]).toBe("Links exhibits to their owners.");
    expect(an.linkDescriptions["AudienceGroup_Audiences"]).toBe("Links audience groups to audiences.");
    expect(an.linkDescriptions["Exhibit_Equipment"]).toBe("Links exhibits to equipment.");
    expect(an.linkDescriptions["Artifact_RelatedArtifact"]).toBeUndefined();
  });

  test("output is deterministic and independent of table order", () => {
    const a = analyze(fx.schema, { ignore: new Set() });
    const shuffled = structuredClone(fx.schema);
    shuffled.tables.reverse();
    expect(analyze(shuffled, { ignore: new Set() })).toEqual(a);
  });
});

describe("temporary data proposals", () => {
  test("name tokens of leftover tables, without false positives", () => {
    const names = ["z_posters", "z_labels", "z_labels_cleaned", "zz_scratch", "tmp_load", "temp_LabelRewrite", "temp_loanBackfill", "Import_Photos", "Import_Slides",
      "OldPhotoNames", "LegacyAlbumMapping", "_SqlLinqerTvpLeases_v1", "Photos_bak", "Folder_v2",
      "Zones", "Templates", "Tasks", "Imports", "Holdings", "Album_Type", "SearchIndex", "Quizzes", "Scene_Quiz", "Bold_Items"];
    const found = proposeTemporary(names.map((n) => [n, n] as const));
    expect(Object.fromEntries(found.map((p) => [p.pattern, p.tables]))).toEqual({
      "*_bak": ["Photos_bak"], "*_v2": ["Folder_v2"], "Import_*": ["Import_Photos", "Import_Slides"], OldPhotoNames: ["OldPhotoNames"],
      LegacyAlbumMapping: ["LegacyAlbumMapping"], "_*": ["_SqlLinqerTvpLeases_v1"], "temp_*": ["temp_LabelRewrite", "temp_loanBackfill"],
      "tmp_*": ["tmp_load"], "z_*": ["z_labels", "z_labels_cleaned", "z_posters"], "zz_*": ["zz_scratch"],
    });
  });

  test("ignored tables leave areas and map rows but keep join guesses as sources only", () => {
    const s = schemaOf([
      table("Photos", [["id", "int"], ["name", "nvarchar(50)"]], ["id"]),
      table("Scenes", [["id", "int"], ["photo", "int"]], ["id"]),
      table("z_copy", [["id", "int"], ["photo", "int"], ["scene", "int"]], ["id"]),
      table("Notes", [["id", "int"], ["z_copy", "int"]], ["id"]),
    ]);
    const an = analyze(s, { ignore: new Set(["z_copy"]) });
    expect(an.areas.flatMap((a) => a.tables.map((t) => t.name))).not.toContain("z_copy");
    expect(an.mapRows.flat()).not.toContain("z_copy");
    expect(an.joins.filter((j) => j.from.startsWith("z_copy.")).map((j) => j.to[0])).toEqual(["Photos.id", "Scenes.id"]);
    expect(an.joins.some((j) => j.to.some((t) => t.startsWith("z_copy.")))).toBe(false);
  });
});

describe("join evidence", () => {
  test("type family mismatch demotes a guess one tier", () => {
    const s = schemaOf([
      table("Projects", [["id", "int"]], ["id"]),
      table("Tasks", [["id", "int"], ["project_id", "int"], ["site_id", "nvarchar(20)"]], ["id"]),
      table("Sites", [["id", "int"]], ["id"]),
    ]);
    const an = analyze(s, { ignore: new Set() });
    expect(an.joins.find((j) => j.from === "Tasks.project_id")).toMatchObject({ to: ["Projects.id"], tier: "high", evidence: ["name"] });
    expect(an.joins.find((j) => j.from === "Tasks.site_id")).toMatchObject({ to: ["Sites.id"], tier: "medium", evidence: ["name", "type-mismatch"] });
  });

  test("view/procedure joins raise a name guess and add module-only candidates at low tier", () => {
    const s = schemaOf([
      table("Files", [["Id", "varchar(50)"], ["status", "int"]]),
      table("FileStatus", [["id", "int"], ["name", "nvarchar(50)"]], ["id"]),
      table("Reviews", [["Id", "int"], ["ObjectRef", "varchar(50)"]], ["Id"]),
    ], { moduleJoins: [
      { from: "Files.status", to: "FileStatus.id", module: "vw_files" },
      { from: "Files.Id", to: "Reviews.ObjectRef", module: "vw_reviews" },
    ] });
    const an = analyze(s, { ignore: new Set() });
    expect(an.joins.find((j) => j.from === "Files.status")).toMatchObject({ to: ["FileStatus.id"], tier: "high", evidence: ["name", "module"] });
    expect(an.joins.find((j) => j.from === "Reviews.ObjectRef")).toMatchObject({ to: ["Files.Id"], tier: "low", rule: "module", evidence: ["module"] });
  });

  test("declared foreign keys are reported as fk and not re-guessed", () => {
    const s = schemaOf([table("Photos", [["id", "int"]], ["id"]), table("Files", [["id", "int"], ["owner_product", "int"]], ["id"])]);
    s.tables[1]!.foreignKeys.push({ columns: ["owner_product"], table: "Photos", refColumns: ["id"] });
    const an = analyze(s, { ignore: new Set() });
    expect(an.joins.filter((j) => j.from === "Files.owner_product")).toEqual([{ from: "Files.owner_product", to: ["Photos.id"], tier: "high", rule: "fk", evidence: ["fk"] }]);
  });

  test("discriminator values come from schema.discriminators", () => {
    const s = schemaOf([table("Tasks", [["id", "int"], ["object_type", "varchar(20)"], ["object_id", "int"]], ["id"])],
      { discriminators: { "Tasks.object_type": ["photo", "scene", "album"] } });
    expect(analyze(s, { ignore: new Set() }).polymorphic).toEqual([{ column: "Tasks.object_id", by: "object_type", values: ["photo", "scene", "album"] }]);
  });

  test("a table's own key joins only when its name names another table", () => {
    const s = schemaOf([
      table("Files", [["id", "int"]], ["id"]),
      table("FilePurge", [["FileId", "int"], ["State", "int"]], ["FileId"]),
      table("DeviceRequestLog", [["sid", "varchar(50)"]], ["sid"]),
      table("SearchClickTracking", [["sid", "varchar(50)"]], ["sid"]),
    ]);
    const an = analyze(s, { ignore: new Set() });
    expect(an.joins.map((j) => `${j.from}>${j.to.join(",")}`)).toEqual(["FilePurge.FileId>Files.id"]);
  });
});

describe("code evidence (opts.code)", () => {
  const code = (joins: CodeEvidence["joins"], extra: Partial<CodeEvidence> = {}): CodeEvidence => ({ joins, discriminators: {}, usage: {}, docs: {}, ...extra });
  const bikes = () => schemaOf([
    table("tblRider", [["riderCode", "varchar(10)"], ["Region", "varchar(10)"], ["name", "varchar(50)"]], ["riderCode", "Region"]),
    table("tblTrip", [["TripID", "int"], ["riderCode", "varchar(10)"], ["Region", "varchar(10)"], ["AgentID", "varchar(20)"], ["Notes", "varchar(50)"]], ["TripID"]),
    table("tblNotices", [["NoticeID", "int"], ["Code", "varchar(10)"], ["userID", "varchar(20)"], ["Region", "varchar(10)"]], ["NoticeID"]),
    table("tblTrip_2025-05-27copy", [["TripID", "int"]], ["TripID"]),
    table("tblTripArchive", [["TripID", "int"]], ["TripID"]),
  ]);

  test("MUSEUM: ORM evidence lifts accepted-join recall from 0.80 to >= 0.97 without losing precision", async () => {
    const models = await Bun.file(new URL("./fixtures/museum-models.json", import.meta.url)).json();
    const orm = extractSqlLinqer(models.files);
    const evidence = code(orm.joins.map((j) => ({ from: j.from.map((p) => p.join(".")), to: j.to.map((p) => p.join(".")), source: "orm" as const, statements: 1 })),
      { discriminators: Object.fromEntries(orm.discriminators.map((d) => [d.column.join("."), d.values])) });
    const truth = new Set(fx.refs.flatMap((r) => r.to.map((t) => `${r.from}>${t.split(".")[0]}`.toLowerCase())));
    const score = (an: Analysis) => {
      const g = new Set(an.joins.filter((j) => j.tier !== "low").flatMap((j) => j.to.map((t) => `${j.from}>${t.split(".")[0]}`.toLowerCase())));
      const ok = [...g].filter((k) => truth.has(k)).length;
      return { precision: ok / g.size, recall: ok / truth.size };
    };
    const before = score(analyze(fx.schema, { ignore: new Set() })), after = score(analyze(fx.schema, { ignore: new Set(), code: evidence }));
    console.log(`analyze high+medium joins on MUSEUM: names only P ${before.precision.toFixed(3)} R ${before.recall.toFixed(3)}; with ORM P ${after.precision.toFixed(3)} R ${after.recall.toFixed(3)}`);
    expect(after.recall).toBeGreaterThanOrEqual(0.97);
    expect(after.precision).toBeGreaterThanOrEqual(0.94);
    const an = analyze(fx.schema, { ignore: new Set(), code: evidence });
    expect(an.polymorphic.filter((p) => p.values).map((p) => [p.column, p.values])).toEqual([
      ["Approvals.ObjectId", ["imageFile"]], ["ChangeLog.object_id", ["artifact", "exhibit", "tour"]], ["Tasks.object_id", ["artifact", "exhibit", "tour"]],
    ]);
    expect(an.joins.find((j) => j.from === "Crate_Items.slot")).toMatchObject({ to: ["Crate_Slots.position"], tier: "high", with: [["crate", "crate"]] });
  });

  test("a composite SQL join covering the target's composite key is high, with its companion; low companions are dropped", () => {
    const an = analyze(bikes(), { ignore: new Set(), code: code([
      { from: ["tblTrip.riderCode", "tblTrip.Region"], to: ["tblRider.riderCode", "tblRider.Region"], source: "sql", statements: 1 },
      { from: ["tblTrip.Region"], to: ["tblRider.Region"], source: "sql", statements: 1 },
    ]) });
    expect(an.joins.find((j) => j.from === "tblTrip.riderCode")).toEqual({ from: "tblTrip.riderCode", to: ["tblRider.riderCode"], tier: "high", rule: "code", evidence: ["code"], with: [["Region", "Region"]] });
    expect(an.joins.some((j) => j.from === "tblTrip.Region" && j.rule === "code")).toBe(false);
  });

  test("SQL tiers: >= 2 statements high, one statement name-consistent medium, unrelated low, self-join low; names resolve case-insensitively", () => {
    const an = analyze(bikes(), { ignore: new Set(), code: code([
      { from: ["TBLNOTICES.code", "tblNotices.userID"], to: ["tblTrip.RIDERCODE", "tblTrip.AgentID"], source: "sql", statements: 2 },
      { from: ["tblTrip.Notes"], to: ["tblNotices.Region"], source: "sql", statements: 1 },
      { from: ["tblTrip.AgentID"], to: ["tblTrip.TripID"], source: "sql", statements: 1 },
      { from: ["tblNotices.Region"], to: ["tblRider.Region"], source: "sql", statements: 1 },
    ]) });
    const get = (c: string) => an.joins.find((j) => j.from === c && j.rule === "code");
    expect(get("tblNotices.Code")).toEqual({ from: "tblNotices.Code", to: ["tblTrip.riderCode"], tier: "high", rule: "code", evidence: ["code"], with: [["userID", "AgentID"]] });
    expect(get("tblTrip.Notes")!.tier).toBe("low");
    expect(get("tblTrip.AgentID")!.tier).toBe("low");
    expect(get("tblNotices.Region")!.tier).toBe("medium");
  });

  test("embedded evidence keeps its stored tier and `with` (no re-tiering)", () => {
    const an = analyze(bikes(), { ignore: new Set(), code: code([
      { from: ["tblTrip.Notes"], to: ["tblNotices.Region"], source: "sql", statements: 0, tier: "medium" } as CodeEvidence["joins"][number],
      { from: ["tblNotices.Code"], to: ["tblRider.riderCode"], source: "sql", statements: 0, tier: "medium", with: [["Region", "Region"]] } as CodeEvidence["joins"][number],
    ]) });
    expect(an.joins.find((j) => j.from === "tblTrip.Notes")).toMatchObject({ tier: "medium", rule: "code" });
    expect(an.joins.find((j) => j.from === "tblNotices.Code")).toMatchObject({ tier: "medium", rule: "code", with: [["Region", "Region"]] });
  });

  test("code replaces name guesses for its column, keeps agreeing evidence, and declared FKs still win", () => {
    const s = schemaOf([
      table("Projects", [["id", "int"]], ["id"]),
      table("Programs", [["id", "int"]], ["id"]),
      table("Tasks", [["id", "int"], ["project_id", "int"], ["program_id", "int"]], ["id"]),
    ]);
    s.tables[2]!.foreignKeys.push({ columns: ["program_id"], table: "Programs", refColumns: ["id"] });
    const an = analyze(s, { ignore: new Set(), code: code([
      { from: ["Tasks.project_id"], to: ["Projects.id"], source: "orm", statements: 1 },
      { from: ["Tasks.program_id"], to: ["Projects.id"], source: "orm", statements: 1 },
    ]) });
    expect(an.joins.filter((j) => j.from === "Tasks.project_id")).toEqual([{ from: "Tasks.project_id", to: ["Projects.id"], tier: "high", rule: "code", evidence: ["code", "name"] }]);
    expect(an.joins.filter((j) => j.from === "Tasks.program_id").map((j) => j.rule)).toEqual(["fk"]);
  });

  test("code discriminators fill polymorphic values", () => {
    const s = schemaOf([table("Tasks", [["id", "int"], ["object_type", "varchar(20)"], ["object_id", "int"]], ["id"]), table("Albums", [["id", "int"]], ["id"]), table("Scenes", [["id", "int"]], ["id"])]);
    const an = analyze(s, { ignore: new Set(), code: code([
      { from: ["Tasks.object_id"], to: ["Albums.id"], source: "orm", statements: 1 },
      { from: ["Tasks.object_id"], to: ["Scenes.id"], source: "orm", statements: 1 },
    ], { discriminators: { "tasks.OBJECT_TYPE": ["scene", "album"] } }) });
    expect(an.polymorphic).toEqual([{ column: "Tasks.object_id", by: "object_type", values: ["scene", "album"] }]);
    expect(an.joins.find((j) => j.from === "Tasks.object_id")).toMatchObject({ to: ["Albums.id", "Scenes.id"], rule: "code" });
  });

  test("unused tables become temporary proposals only when the name also looks like a copy", () => {
    const an = analyze(bikes(), { ignore: new Set(), code: code([], { usage: { tblRider: 4, tblTrip: 9, tblNotices: 1 } }) });
    expect(an.temporary).toEqual([{ pattern: "tblTrip_2025-05-27copy", tables: ["tblTrip_2025-05-27copy"], reason: "unused" }]);
    expect(analyze(bikes(), { ignore: new Set() }).temporary).toEqual([]);
  });
});
