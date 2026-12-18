import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSql, parseSqlDeep, type SqlCatalog, type SqlTable } from "../../skills/sql-schema-explorer/scripts/lib/code/sql.ts";
import { sqlUnits } from "../../skills/sql-schema-explorer/scripts/lib/code/literals.ts";
import { decode, isSecretName, walkCode } from "../../skills/sql-schema-explorer/scripts/lib/code/walk.ts";
import { codeEvidence, scanCode } from "../../skills/sql-schema-explorer/scripts/lib/code/scan.ts";
import { parseModules } from "../../skills/sql-schema-explorer/scripts/lib/modules.ts";
import { mini, table } from "./fixtures/mini.ts";

const schema = () => mini([
  table("tblRider", ["riderCode", "Region", "StationCode", "riderName", "PlanType"], { primaryKey: ["riderCode", "StationCode"] }),
  table("tblTrip", ["riderCode", "AgentID", "Region", "Status"], { primaryKey: [] }),
  table("tblAudit", ["ID", "Code", "userID"]),
  table("PlanType", ["ID", "Name"]),
  table("Tasks", ["Id", "object_type", "object_id", "parent_id"]),
  table("Photos", ["Id", "name"]),
  { ...table("vTrip", ["riderCode"]), kind: "view", primaryKey: [] },
]);
const cat = (): SqlCatalog => {
  const s = schema();
  const map = new Map<string, SqlTable>(s.tables.map((t) => [t.name.toLowerCase(), { key: t.name, kind: t.kind, columns: new Map(t.columns.map((c) => [c.name.toLowerCase(), c.name])) }]));
  return { table: (n) => map.get(n.toLowerCase()) ?? map.get(n.split(".").pop()!.toLowerCase()), norm: (x) => x.toLowerCase() };
};
const pairsOf = (sql: string) => {
  const ids = new Map<number, number>();
  return parseSqlDeep(sql, cat()).statements.flatMap((s) => s.pairs.map((p) => `${ids.get(p.group) ?? ids.set(p.group, ids.size + 1).size}:${[p.a, p.b].sort().join("=")}${p.via === "direct" ? "" : `(${p.via})`}`));
};

describe("SQL parser", () => {
  test("aliases, brackets, composite ON pairs grouped by clause", () => {
    const pairs = pairsOf("SELECT * FROM [dbo].[tblAudit] a WITH (NOLOCK) LEFT JOIN tblTrip r ON ((a.Code = r.[riderCode]) AND (a.userID = r.AgentID)) JOIN tblRider p ON p.riderCode = r.riderCode");
    expect(pairs).toEqual(["1:tblAudit.Code=tblTrip.riderCode", "1:tblAudit.userID=tblTrip.AgentID", "2:tblRider.riderCode=tblTrip.riderCode"]);
  });
  test("derived tables, CTE chains, one-level temp lineage, implicit WHERE joins", () => {
    expect(pairsOf("SELECT * FROM tblAudit a LEFT JOIN (SELECT riderCode, AgentID FROM tblTrip) r ON a.Code = r.riderCode")).toEqual(["1:tblAudit.Code=tblTrip.riderCode(derived)"]);
    expect(pairsOf("WITH x AS (SELECT riderCode FROM tblTrip), y AS (SELECT Code FROM tblAudit) SELECT * FROM x JOIN y ON y.Code = x.riderCode")).toEqual(["1:tblAudit.Code=tblTrip.riderCode(cte)"]);
    expect(pairsOf("SELECT riderCode, Region INTO #t FROM tblTrip WHERE Status = 'x'; SELECT * FROM tblRider p, #t t WHERE p.riderCode = t.riderCode AND p.Region = t.Region")).toEqual([
      "1:tblRider.riderCode=tblTrip.riderCode(temp)", "1:tblRider.Region=tblTrip.Region(temp)",
    ]);
    expect(pairsOf("DECLARE @t TABLE (Code varchar(10)); INSERT @t SELECT Code FROM tblAudit; SELECT * FROM @t t JOIN tblRider p ON p.riderCode = t.Code")).toEqual(["1:tblAudit.Code=tblRider.riderCode(temp)"]);
  });
  test("unresolved temp tables are counted, not guessed; views and UPDATE SET assignments are not joins", () => {
    const r = parseSql("SELECT * FROM #nowhere n JOIN tblRider p ON p.riderCode = n.Code; UPDATE r SET r.Region = p.Region FROM tblTrip r JOIN vTrip v ON v.riderCode = r.riderCode JOIN tblRider p ON p.riderCode = r.riderCode", cat());
    expect(r.unresolvedTemp).toBe(1);
    expect(r.statements.flatMap((s) => s.pairs.map((p) => [p.a, p.b].sort().join("=")))).toEqual(["tblRider.riderCode=tblTrip.riderCode"]);
  });
  test("dynamic SQL in single- and double-quoted strings; literal filters", () => {
    const sql = `SET @s = 'SELECT * FROM tblAudit a JOIN tblRider p ON a.Code = p.riderCode WHERE t.x = ''y'''; SET @q = "SELECT * FROM Tasks t WHERE t.object_type = 'photo' OR t.object_type = ' +@T + '"`;
    const r = parseSqlDeep(sql, cat());
    expect(r.statements.flatMap((s) => s.pairs.map((p) => [p.a, p.b].sort().join("=")))).toEqual(["tblAudit.Code=tblRider.riderCode"]);
    expect(r.statements.flatMap((s) => s.literals)).toEqual([{ column: "Tasks.object_type", values: ["photo"] }]);
  });
  test("stored view text of MySQL and PostgreSQL: backticks, parenthesized joins, casts, ANY lists", () => {
    const joins = ["1:Photos.Id=Tasks.object_id", "2:Tasks.parent_id=tblAudit.ID"];
    expect(pairsOf("select `t`.`Id` AS `Id` from ((`db`.`Tasks` `t` join `db`.`Photos` `p` on((`p`.`Id` = `t`.`object_id`))) join `db`.`tblAudit` `a` on((`a`.`ID` = `t`.`parent_id`)))")).toEqual(joins);
    expect(pairsOf("SELECT t.\"Id\" FROM ((\"Tasks\" t JOIN \"Photos\" p ON ((p.\"Id\" = (t.object_id)::integer))) JOIN \"tblAudit\" a ON ((a.\"ID\" = t.parent_id))) WHERE ((t.object_type)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[]))")).toEqual(joins);
  });
  test("alias-insensitive statement hashes", () => {
    const h = (s: string) => parseSql(s, cat()).statements[0]!.hash;
    expect(h("SELECT * FROM tblAudit a JOIN tblRider p ON a.Code = p.riderCode")).toBe(h("select *\n from tblAudit AS x join tblRider y on x.Code=y.riderCode"));
    expect(h("SELECT * FROM tblAudit a JOIN tblRider p ON a.Code = p.riderCode")).not.toBe(h("SELECT * FROM tblAudit a JOIN tblRider p ON a.Code = p.riderCode WHERE a.ID > 1"));
  });
});

describe("code string literals", () => {
  test("C# regular, verbatim, interpolated and concatenated strings", () => {
    const src = 'var a = "SELECT * FROM tblAudit a " +\n  "JOIN tblRider p ON a.Code = p.riderCode";\nvar b = @"UPDATE x SET ""y"" = 1\nFROM tblTrip r";\nvar c = $"SELECT * FROM Tasks t WHERE t.Id = {id}";\n// "SELECT * FROM commented"';
    expect(sqlUnits(src, ".cs")).toEqual([
      { text: "SELECT * FROM tblAudit a JOIN tblRider p ON a.Code = p.riderCode", line: 1 },
      { text: 'UPDATE x SET "y" = 1\nFROM tblTrip r', line: 3 },
      { text: "SELECT * FROM Tasks t WHERE t.Id =  @p ", line: 5 },
    ]);
  });
  test("operands between literals become placeholders; JS templates, Python triple quotes, VB", () => {
    expect(sqlUnits('q = "SELECT * FROM tblAudit WHERE Code = " + code + " AND userID = 1";', ".cs")[0]!.text).toBe("SELECT * FROM tblAudit WHERE Code =  @p  AND userID = 1");
    expect(sqlUnits('# was "SELECT * FROM Old o JOIN Gone g ON g.Id = o.gone"\nq = "SELECT * FROM Tasks t JOIN Photos a ON a.Id = t.object_id"', ".rb").map((u) => u.text)).toEqual(["SELECT * FROM Tasks t JOIN Photos a ON a.Id = t.object_id"]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the input is JavaScript source text
    expect(sqlUnits("const q = `SELECT * FROM Tasks t JOIN Photos a ON a.Id = t.object_id WHERE t.Id = ${id}`;", ".ts")[0]!.text).toContain("a.Id = t.object_id");
    expect(sqlUnits('q = """\nSELECT * FROM Tasks t\nJOIN Photos a ON a.Id = t.object_id\n"""', ".py")[0]!.line).toBe(1);
    expect(sqlUnits('Dim q = "SELECT * FROM Tasks t " & _\n "JOIN Photos a ON a.Id = t.object_id" \' comment "SELECT x FROM y"', ".vb")).toEqual([{ text: "SELECT * FROM Tasks t JOIN Photos a ON a.Id = t.object_id", line: 1 }]);
  });
});

describe("walk", () => {
  test("BOM decoding (UTF-8, UTF-16LE, UTF-16BE) and NUL rejection", () => {
    const le = new Uint8Array([0xff, 0xfe, ...[..."SELECT"].flatMap((c) => [c.charCodeAt(0), 0])]);
    const be = new Uint8Array([0xfe, 0xff, ...[..."SELECT"].flatMap((c) => [0, c.charCodeAt(0)])]);
    expect(decode(le)).toBe("SELECT");
    expect(decode(be)).toBe("SELECT");
    expect(decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))).toBe("A");
    expect(decode(new Uint8Array([0x41, 0, 0x42]))).toBeNull();
  });
  test("a file over 1 MB is read like any other", () => {
    const root = mkdtempSync(join(tmpdir(), "sse-walk-large-"));
    try {
      const text = `${"-- filler line for a large migration\n".repeat(40_000)}SELECT * FROM Orders;\n`;
      expect(text.length).toBeGreaterThan(1_000_000);
      writeFileSync(join(root, "big.sql"), text);
      const r = walkCode([{ root, label: ".", exclude: [] }]);
      expect(r.skipped).toEqual([]);
      expect(r.files.map((f) => [f.rel, f.text.length])).toEqual([["big.sql", text.length]]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("secret files are never opened; skipped dirs, excludes and extension rules; per-dir counts", () => {
    const root = mkdtempSync(join(tmpdir(), "sse-walk-"));
    try {
      const files: Record<string, string> = {
        "appsettings.json": "{}", "appsettings.Development.json": "{}", ".env": "X=1", ".env.local.js": "x", "Web.config": "<x/>", "secrets.cs": "x", "cert.pfx": "x",
        "src/a.sql": "SELECT 1", "src/b.cs": "class B {}", "src/readme.md": "x", "node_modules/m/x.js": "x", "bin/x.cs": "x", ".old/x.sql": "x", "wwwroot/lib/j.js": "x", "root.ts": "x",
        "packages/db/schema.ts": "x", "packages/db/lib.min.js": "x", "old/packages/Dapper.2.1.35/lib/a.cs": "x", "pom.xml": "<project/>",
      };
      for (const [rel, text] of Object.entries(files)) { mkdirSync(join(root, rel, ".."), { recursive: true }); writeFileSync(join(root, rel), text); }
      const opened: string[] = [];
      const r = walkCode([{ root, label: ".", exclude: [".old/**"] }], (p) => { opened.push(p.replaceAll("\\", "/").slice(root.length + 1)); return new TextEncoder().encode("x"); });
      // `packages` is source in a JavaScript monorepo and NuGet's download folder elsewhere; XML is kept only when it maps SQL.
      expect(opened.sort()).toEqual(["packages/db/schema.ts", "pom.xml", "root.ts", "src/a.sql", "src/b.cs"]);
      expect(r.counts).toEqual({ ".": 1, packages: 1, src: 2 });
      for (const n of ["appsettings.json", ".env", "Web.config", "secrets.cs", "MySecrets.cs", "AwsCredentials.cs", "cert.pfx", "id_rsa"]) expect(isSecretName(n)).toBe(true);
      expect(isSecretName("Photos.cs")).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("scanner", () => {
  const withTree = (files: Record<string, string | Uint8Array>, fn: (root: string) => void) => {
    const root = mkdtempSync(join(tmpdir(), "sse-scan-"));
    try {
      for (const [rel, text] of Object.entries(files)) { mkdirSync(join(root, rel, ".."), { recursive: true }); writeFileSync(join(root, rel), text); }
      fn(root);
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  const utf16 = (s: string) => new Uint8Array([0xff, 0xfe, ...[...s].flatMap((c) => [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8])]);
  test("copies count once (incl. UTF-16 copies); composites keep the main pair first; orientation toward keys; sites stay in code.json", () => {
    const proc = "SELECT * FROM tblTrip r JOIN tblRider p ON p.Region = r.Region AND p.riderCode = r.riderCode";
    withTree({
      "a.sql": proc,
      "copy/a.sql": utf16(proc),
      "b.sql": "SELECT * FROM tblAudit a JOIN tblRider p ON a.Code = p.riderCode;\nSELECT * FROM tblAudit a JOIN tblRider p ON a.Code = p.riderCode WHERE a.ID = 2",
      "c.cs": 'var q = "SELECT * FROM Tasks t JOIN Tasks parent ON parent.Id = t.parent_id";',
    }, (root) => {
      const s = scanCode(schema(), [{ root, label: "code", exclude: [] }]);
      expect(s.stats.duplicateStatements).toBe(1);
      const composite = s.joins.find((j) => j.from.length > 1)!;
      expect(composite).toMatchObject({ from: ["tblTrip.riderCode", "tblTrip.Region"], to: ["tblRider.riderCode", "tblRider.Region"], source: "sql", statements: 1 });
      expect(s.joins.find((j) => j.from[0] === "tblAudit.Code")).toMatchObject({ to: ["tblRider.riderCode"], statements: 2 });
      expect(s.joins.find((j) => j.from[0] === "Tasks.parent_id")).toMatchObject({ to: ["Tasks.Id"], statements: 1 });
      expect(s.joins.find((j) => j.from[0] === "tblAudit.Code")!.sites[0]).toEqual({ path: join(root, "b.sql"), line: 1 });
      expect(s.files).toEqual({ "code/.": 3, "code/copy": 1 });
      expect(s.usage["PlanType"]).toBe(0);
      expect(s.usage["tblRider"]).toBe(3);
      expect(JSON.stringify(codeEvidence(s))).not.toContain(root.replaceAll("\\", "\\\\"));
    });
  });
  test("SqlLinqer models are resolved case-insensitively and merged; keys feed orientation; discriminators filtered", () => {
    withTree({
      "m.cs": `
        [SqlTable("TASKS")] public class Job { [SqlPrimaryKey, SqlColumn("id")] public int Id { get; set; } [SqlColumn("OBJECT_ID")] public int Obj { get; set; } [SqlColumn("object_type")] public string Kind { get; set; }
          [SqlOneToOne("Obj")] [SqlConditionParentConstant("Kind", "scene")] public Item Scene { get; set; } [SqlOneToOne("Nope")] public Item Other { get; set; } }
        /// <summary>Content items.</summary>
        [SqlTable("photos")] public class Item { [SqlPrimaryKey] public int ID { get; set; }
          [SqlOneToMany("Obj")] public List<Job> Jobs { get; set; } }`,
      "q.sql": "SELECT * FROM Tasks t JOIN Photos a ON a.Id = t.object_id WHERE t.object_type IN ('photo', ' +@x + ')",
    }, (root) => {
      const s = scanCode(schema(), [{ root, label: ".", exclude: [] }]);
      expect(s.stats.tools).toEqual({ SqlLinqer: { stated: 2, matched: 2 } });
      expect(s.joins.filter((j) => j.source === "orm")).toEqual([{ from: ["Tasks.object_id"], to: ["Photos.Id"], source: "orm", statements: 2, sites: [{ path: join(root, "m.cs"), line: 3 }, { path: join(root, "m.cs"), line: 6 }] }]);
      expect(s.discriminators).toEqual({ "Tasks.object_type": ["photo", "scene"] });
      expect(s.docs).toEqual({ Photos: "Content items." });
      expect(s.usage["Tasks"]).toBe(2);
    });
  });
  test("a column of a composite key points at the table whose whole key it names", () => {
    const s = mini([table("Books", ["id"]), table("BookTags", ["book_id", "tag_id"], { primaryKey: ["book_id", "tag_id"] })]);
    withTree({ "q.sql": "SELECT * FROM Books b JOIN BookTags t ON b.id = t.book_id" }, (root) => {
      expect(scanCode(s, [{ root, label: ".", exclude: [] }]).joins).toMatchObject([{ from: ["BookTags.book_id"], to: ["Books.id"] }]);
    });
  });
});

describe("module parser upgrade", () => {
  test("keeps composite pairs and non-key pairs, orients toward keys, skips key = key", () => {
    const s = schema();
    const r = parseModules([{ schema: "dbo", name: "sp", definition: "SELECT * FROM tblTrip r JOIN tblRider p ON p.riderCode = r.riderCode AND p.Region = r.Region JOIN tblAudit a ON a.Code = r.riderCode JOIN Photos x ON x.Id = a.ID" }], s.tables, "dbo", (t) => t.name);
    expect(r.moduleJoins.map((j) => `${j.from}->${j.to}`)).toEqual(["tblTrip.Region->tblRider.Region", "tblTrip.riderCode->tblAudit.Code", "tblTrip.riderCode->tblRider.riderCode"]);
  });
});
