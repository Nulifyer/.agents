import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { JsonError, parseJson } from "../../skills/sql-schema-explorer/scripts/lib/json.ts";
import { execDocument, findConnection, listConnections, pickConnection, type Row, SqlgoError, targetArgs } from "../../skills/sql-schema-explorer/scripts/lib/sqlgo.ts";
import { assembleCatalog, catalogSections, checkMssqlDocument, extractCatalog, mssqlBatch } from "../../skills/sql-schema-explorer/scripts/lib/extract.ts";
import { parseModules } from "../../skills/sql-schema-explorer/scripts/lib/modules.ts";
import { keyCollisions, mssqlType, normalizeCatalog, schemaErrors, tableKey } from "../../skills/sql-schema-explorer/scripts/lib/normalize.ts";
import { fingerprint, stableStringify } from "../../skills/sql-schema-explorer/scripts/lib/fingerprint.ts";
import { mini, table } from "./fixtures/mini.ts";

const FAKE = new URL("./fixtures/fake-sqlgo.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const withFake = async <T>(mode: string, fn: () => Promise<T>, doc?: string): Promise<T> => {
  const saved = { bin: process.env.SQLGO_BIN, mode: process.env.FAKE_SQLGO_MODE, doc: process.env.FAKE_SQLGO_DOC };
  process.env.SQLGO_BIN = FAKE;
  process.env.FAKE_SQLGO_MODE = mode;
  if (doc) process.env.FAKE_SQLGO_DOC = doc; else delete process.env.FAKE_SQLGO_DOC;
  try { return await fn(); } finally {
    for (const [k, v] of [["SQLGO_BIN", saved.bin], ["FAKE_SQLGO_MODE", saved.mode], ["FAKE_SQLGO_DOC", saved.doc]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};

describe("json", () => {
  test("reports line and column", () => {
    try { parseJson('{\n  "a": 1,\n  "b": x\n}'); throw new Error("no throw"); } catch (e) {
      expect(e).toBeInstanceOf(JsonError);
      expect((e as JsonError).line).toBe(3);
      expect((e as JsonError).column).toBe(8);
    }
  });
  test("reports duplicate keys with paths", () => {
    expect(parseJson('{"areas":{"A":[],"A":[]},"x":1,"x":2}').duplicates).toEqual(["areas.A", "x"]);
  });
  test("parses what JSON.parse parses", () => {
    const text = '{"a":[1,-2.5e3,true,false,null,"\\u00e9\\n"],"b":{}}';
    expect(parseJson(text).value).toEqual(JSON.parse(text));
  });
});

describe("sqlgo", () => {
  test("exit 0 with one row returns the parsed doc", async () => {
    expect(await withFake("ok", () => execDocument({ connection: "c" }, "select 1"), '{"database":"x"}')).toEqual({ database: "x" });
  });
  test("exit 3 passes the database message through", async () => {
    await expect(withFake("exit3", () => execDocument({ connection: "c" }, "q"))).rejects.toThrow(/database error: query: mssql: Database 'nope' does not exist/);
  });
  test("exit 5 is an unexpected row cap", async () => {
    await expect(withFake("exit5", () => execDocument({ connection: "c" }, "q"))).rejects.toThrow(/unexpected row cap/);
  });
  test("two rows are rejected", async () => {
    await expect(withFake("tworows", () => execDocument({ connection: "c" }, "q"))).rejects.toThrow(/returned 2 rows/);
  });
  test("a result without a doc column is rejected", async () => {
    await expect(withFake("badcol", () => execDocument({ connection: "c" }, "q"))).rejects.toThrow(/one column named doc/);
  });
  test("missing binary gives an actionable message", async () => {
    const saved = process.env.SQLGO_BIN;
    process.env.SQLGO_BIN = "C:/definitely/missing/sqlgo-nope.exe";
    try { await expect(execDocument({ connection: "c" }, "q")).rejects.toThrow(/sqlgo was not found.*--source/); } finally { if (saved === undefined) delete process.env.SQLGO_BIN; else process.env.SQLGO_BIN = saved; }
  });
  test("conns list drops user fields; lookup by host and database", async () => {
    const list = await withFake("ok", () => listConnections());
    expect(list).toEqual([
      { name: "Catalog", driver: "mssql", host: "SQL1.example.org", database: "" },
      { name: "Other", driver: "sqlserver", host: "SQL2.example.org", database: "x" },
      { name: "Pg", driver: "postgres", host: "pg.example.org", database: "shop" },
      { name: "Pg2", driver: "postgres", host: "pg.example.org:5433", database: "shop" },
      { name: "Ora", driver: "oracle", host: "ora.example.org", database: "x" },
    ]);
    expect(JSON.stringify(list)).not.toContain("secret-user");
    expect(pickConnection(list, "mssql", "sql1.EXAMPLE.org", "museumdb").name).toBe("Catalog");
    expect(pickConnection(list, "mssql", "SQL2.example.org", "X").name).toBe("Other");
    expect(() => pickConnection(list, "mssql", "SQL2.example.org", "y")).toThrow(/pass --conn/);
    expect(() => pickConnection(list, "mssql", "nohost", "y")).toThrow(SqlgoError);
    expect(pickConnection(list, "postgres", "pg.example.org", "shop").name).toBe("Pg");
    expect(pickConnection(list, "postgres", "pg.example.org:5433", "shop").name).toBe("Pg2");
    const lite = [{ name: "L", driver: "sqlite", host: "", database: "/data/app.db" }, { name: "W", driver: "sqlite", host: "", database: "C:\\data\\other.db" }];
    expect(pickConnection(lite, "sqlite", null, "other.db").name).toBe("W");
    expect(() => pickConnection(lite, "sqlite", null, "x.db")).toThrow(/no saved sqlgo connection opens/);
    expect(findConnection(list, "catalog").name).toBe("Catalog");
    expect(() => findConnection(list, "nope")).toThrow(/no saved sqlgo connection named nope/);
  });
});

describe("extract", () => {
  test("batch prefixes USE with an escaped name and rejects odd names", () => {
    expect(mssqlBatch("dev-catalog").startsWith("USE [dev-catalog];\n")).toBe(true);
    expect(mssqlBatch("dev-catalog")).toContain("FOR JSON PATH");
    expect(() => mssqlBatch("x]; DROP TABLE y; --")).toThrow(/unsupported database name/);
    expect(() => mssqlBatch("")).toThrow();
  });
  test("query reads catalog views only", () => {
    const sql = readFileSync(new URL("../../skills/sql-schema-explorer/scripts/queries/mssql.sql", import.meta.url), "utf8").replace(/--[^\n]*/g, "");
    for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+([\w.]+)/gi)) expect(m[1]!.toLowerCase()).toMatch(/^sys\./);
  });
  test("guards: wrong database, no user tables; case-insensitive name compare", () => {
    const doc = { database: "MUSEUMDB", objects: [{ kind: "table" }], modules: null };
    expect(checkMssqlDocument(doc, "museumdb").database).toBe("MUSEUMDB");
    expect(() => checkMssqlDocument({ ...doc, database: "master" }, "museumdb")).toThrow(/connected to database master, not museumdb/);
    expect(() => checkMssqlDocument({ ...doc, objects: [] }, "museumdb")).toThrow(/no user tables/);
    expect(checkMssqlDocument({ ...doc, database: "master" }, "master").database).toBe("master");
  });
  test("extractCatalog end to end through the fake", async () => {
    const raw = await withFake("ok", () => extractCatalog("mssql", { connection: "Catalog" }, "db1"));
    expect(raw.database).toBe("db1");
    await expect(withFake("ok", () => extractCatalog("mssql", { connection: "Catalog" }, "db2"))).rejects.toThrow(/not db2/);
  });
});

describe("modules", () => {
  const tables = [
    table("Tasks", ["Id", "object_type", "object_id", "owner"]),
    table("Photos", ["Id", "name"]),
    table("Employees", ["Id", "name"]),
    table("NoPk", ["id", "x"], { primaryKey: [] }),
    { ...table("vX", ["Id"]), kind: "view" as const, primaryKey: [] },
  ];
  const keyOf = (t: { schema: string; name: string }) => tableKey(t, "dbo");
  test("orients joins toward the key side and resolves reused aliases in order", () => {
    const def = `-- a.Id = t.owner in a comment
      SELECT * FROM dbo.[Tasks] t LEFT JOIN Photos a ON a.Id = t.object_id AND t.object_type = 'photo'
      UNION SELECT * FROM Tasks t JOIN Employees a ON t.owner = a.Id
      /* x.y = z.w */ JOIN NoPk n ON n.id = t.owner JOIN vX v ON v.Id = t.owner WHERE t.object_type IN ('scene','album') AND 'x = a.Id' <> ''`;
    const r = parseModules([{ schema: "dbo", name: "v1", definition: def }], tables, "dbo", keyOf);
    expect(r.moduleJoins).toEqual([
      { from: "Tasks.object_id", to: "Photos.Id", module: "v1" },
      { from: "Tasks.owner", to: "Employees.Id", module: "v1" },
      { from: "Tasks.owner", to: "NoPk.id", module: "v1" },
    ]);
    expect(r.discriminators).toEqual({ "Tasks.object_type": ["album", "photo", "scene"] });
  });
  test("ignores modules without text and joins between unknown aliases", () => {
    expect(parseModules([{ schema: "dbo", name: "p", definition: null }, { schema: "dbo", name: "q", definition: "SELECT x.a = y.b" }], tables, "dbo", keyOf)).toEqual({ moduleJoins: [], discriminators: {} });
  });
});

describe("normalize", () => {
  test("type text", () => {
    const c = { ordinal: 1, name: "c", userType: false, nullable: true, identity: false, computed: false, default: null, comment: null, precision: 0, scale: 0 };
    expect(mssqlType({ ...c, baseType: "nvarchar", maxLength: 510 })).toBe("nvarchar(255)");
    expect(mssqlType({ ...c, baseType: "nvarchar", maxLength: -1 })).toBe("nvarchar(max)");
    expect(mssqlType({ ...c, baseType: "varchar", maxLength: 50 })).toBe("varchar(50)");
    expect(mssqlType({ ...c, baseType: "decimal", maxLength: 9, precision: 18, scale: 2 })).toBe("decimal(18,2)");
    expect(mssqlType({ ...c, baseType: "datetime2", maxLength: 8, scale: 3 })).toBe("datetime2(3)");
    expect(mssqlType({ ...c, baseType: "datetime2", maxLength: 8, scale: 7 })).toBe("datetime2");
    expect(mssqlType({ ...c, baseType: "int", maxLength: 4 })).toBe("int");
  });
  test("raw catalog to schema@1 with keys, PK, FKs, comments, collation", () => {
    const raw = {
      format: "schema-explorer/raw@1" as const, dialect: "mssql" as const, defaultSchema: "dbo", database: "db1", serverVersion: "16", collation: "Latin1_General_100_CS_AS",
      objects: [
        { schema: "dbo", name: "A", kind: "table" as const, comment: "Table A", columns: [{ ordinal: 1, name: "Id", baseType: "int", userType: false, maxLength: 4, precision: 10, scale: 0, nullable: false, identity: true, computed: false, default: null, comment: null }], indexes: [{ name: "PK_A", primary: true, unique: true, columns: [{ c: "Id" }] }], foreignKeys: null },
        { schema: "sales", name: "B", kind: "table" as const, comment: null, columns: [{ ordinal: 1, name: "a", baseType: "int", userType: false, maxLength: 4, precision: 10, scale: 0, nullable: true, identity: false, computed: false, default: "((0))", comment: "points at A" }], indexes: null, foreignKeys: [{ name: "FK", refSchema: "dbo", refTable: "A", columns: [{ from: "a", to: "Id" }] }] },
      ],
      modules: [],
    };
    const s = normalizeCatalog(raw, "host");
    expect(s.caseSensitive).toBe(true);
    expect(s.server).toBe("host");
    expect(s.tables[0]).toEqual({ schema: "dbo", name: "A", kind: "table", primaryKey: ["Id"], unique: [], columns: [{ name: "Id", type: "int", nullable: false, identity: true, pk: true }], foreignKeys: [], comment: "Table A" });
    expect(s.tables[1]!.foreignKeys).toEqual([{ columns: ["a"], table: "A", refColumns: ["Id"] }]);
    expect(s.tables[1]!.columns[0]).toEqual({ name: "a", type: "int", nullable: true, default: "((0))", comment: "points at A" });
    expect(tableKey(s.tables[1]!, "dbo")).toBe("sales.B");
    expect(schemaErrors(s)).toEqual([]);
  });
  test("schemaErrors catches hand-fill mistakes", () => {
    const s = mini();
    s.tables[0]!.columns.push({ name: "ID", type: "int", nullable: true });
    s.tables[1]!.foreignKeys.push({ columns: ["album"], table: "Nope", refColumns: ["id"] });
    Object.assign(s.tables[2]!.columns[0]!, { nullable: "no" });
    Object.assign(s, { extra: 1 });
    const errors = schemaErrors(s).join("\n");
    expect(errors).toContain("duplicate column ID");
    expect(errors).toContain("unknown table Nope");
    expect(errors).toContain("nullable: required boolean");
    expect(errors).toContain("extra: unknown field");
  });
  test("schemaErrors names foreign-key columns and module joins that do not fit", () => {
    const s = mini();
    s.tables[1]!.foreignKeys.push({ columns: ["nope"], table: "Photos", refColumns: ["zip"] });
    Object.assign(s, { moduleJoins: [1] });
    const errors = schemaErrors(s).join("\n");
    expect(errors).toContain("tables[1].foreignKeys[0].columns: unknown column nope");
    expect(errors).toContain("tables[1].foreignKeys[0].refColumns: Photos has no column zip");
    expect(errors).toContain("moduleJoins[0]: must be");
  });
  test("keyCollisions finds a dotted default-schema name that hides another table", () => {
    const s = mini();
    expect(keyCollisions(s)).toEqual([]);
    s.tables.push({ ...s.tables[0]!, name: "hr.Staff" }, { ...s.tables[0]!, schema: "hr", name: "Staff" });
    expect(keyCollisions(s)).toEqual(["[dbo].[hr.Staff] and [hr].[Staff] are both named hr.Staff"]);
  });
  test("museumdb fixture is valid and holds no module text or row data", () => {
    const text = readFileSync(new URL("./fixtures/museum.schema.json", import.meta.url), "utf8");
    const s = JSON.parse(text);
    expect(schemaErrors(s)).toEqual([]);
    expect(text).not.toMatch(/"definition"|"approxRows"|CREATE\s+VIEW/i);
    expect(s.tables.length).toBe(95);
    expect(s.discriminators["Tasks.object_type"]).toEqual(["artifact", "exhibit", "tour"]);
  });
});

describe("fingerprint", () => {
  test("ignores key order, changes with content", () => {
    const a = mini();
    const b = JSON.parse(stableStringify(a));
    expect(fingerprint(b)).toBe(fingerprint(a));
    b.moduleJoins.push({ from: "Tasks.owner", to: "Employees.id", module: "v" });
    expect(fingerprint(b)).not.toBe(fingerprint(a));
  });
});

describe("other engines", () => {
  const rowsOf = (db: Database, sql: string) => db.query(sql).all().map((r) => Object.fromEntries(Object.entries(r as object).map(([k, v]) => [k, v === null ? "" : String(v)])) as Row);

  test("queries read catalogs only, one statement per section", () => {
    const allowed = { postgres: /^(pg_catalog\.|lateral$)/, mysql: /^information_schema\./, sqlite: /^(sqlite_schema$|pragma_\w+$)/ };
    for (const dialect of ["postgres", "mysql", "sqlite"] as const) {
      const sections = catalogSections(dialect, "shop");
      expect(Object.keys(sections)).toEqual(["info", "objects", "columns", "keys", "foreign_keys", "modules"]);
      for (const sql of Object.values(sections)) {
        const code = sql.replace(/--[^\n]*/g, "");
        expect(code.trim().endsWith(";")).toBe(true);
        expect(code.split(";").length).toBe(2);
        expect(code).not.toContain(":database");
        for (const m of code.matchAll(/\b(?:FROM|JOIN)\s+([\w.]+)/gi)) expect(m[1]!.toLowerCase()).toMatch(allowed[dialect]);
      }
    }
    expect(() => catalogSections("mysql", "x'; DROP TABLE y; --")).toThrow(/unsupported database name/);
  });

  test("the SQLite queries describe a real database", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE customers(id INTEGER PRIMARY KEY, email TEXT UNIQUE, anything)");
    db.run("CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id INT REFERENCES customers, kind TEXT DEFAULT 'x')");
    db.run("CREATE TABLE lines(order_id INT REFERENCES orders(id), line INT NOT NULL, PRIMARY KEY(order_id, line))");
    db.run("CREATE TABLE ships(o INT, l INT, n INT, FOREIGN KEY(o, l) REFERENCES lines)");
    db.run("CREATE UNIQUE INDEX part ON ships(n) WHERE n > 1");
    db.run("CREATE TABLE notes(id INTEGER PRIMARY KEY, order_ref INT)");
    db.run('CREATE VIEW v AS SELECT n.id FROM notes n JOIN "orders" o ON o.id = n.order_ref');
    const sections = catalogSections("sqlite", "app.db");
    const rows = Object.fromEntries(Object.entries(sections).map(([k, sql]) => [k, rowsOf(db, sql)])) as Parameters<typeof assembleCatalog>[1];
    const s = normalizeCatalog(assembleCatalog("sqlite", rows, "app.db"), null);
    expect(schemaErrors(s)).toEqual([]);
    const t = (name: string) => s.tables.find((x) => x.name === name)!;
    expect(s).toMatchObject({ dialect: "sqlite", database: "app.db", defaultSchema: "main", caseSensitive: false });
    expect(t("customers")).toMatchObject({ primaryKey: ["id"], unique: [["email"]], columns: [{ name: "id", type: "integer", nullable: false, identity: true, pk: true }, { name: "email", type: "text" }, { name: "anything", type: "any" }] });
    expect(t("orders").foreignKeys).toEqual([{ columns: ["customer_id"], table: "customers", refColumns: ["id"] }]);
    expect(t("lines").primaryKey).toEqual(["order_id", "line"]);
    expect(t("ships")).toMatchObject({ unique: [], foreignKeys: [{ columns: ["o", "l"], table: "lines", refColumns: ["order_id", "line"] }] });
    expect(t("v").kind).toBe("view");
    expect(s.moduleJoins).toEqual([{ from: "notes.order_ref", to: "orders.id", module: "v" }]);
  });

  const rows = {
    "AS database_name": [{ database_name: "shop", server_version: "18", default_schema: "public" }],
    "AS kind": [{ schema_name: "public", object_name: "orders", kind: "table", comment: "Sales" }, { schema_name: "public", object_name: "users", kind: "table", comment: null }],
    "AS data_type": [
      { schema_name: "public", object_name: "orders", position: 1, column_name: "id", data_type: "bigint", nullable: "0", is_identity: "1", default_value: "", comment: "" },
      { schema_name: "public", object_name: "orders", position: 2, column_name: "user_id", data_type: "character varying(20)", nullable: "1", is_identity: "0", default_value: "", comment: "Buyer" },
      { schema_name: "public", object_name: "users", position: 1, column_name: "id", data_type: "timestamp(3) with time zone", nullable: "0", is_identity: "0", default_value: "", comment: "" },
    ],
    "AS is_primary": [{ schema_name: "public", object_name: "users", key_name: "pk", is_primary: "1", position: 1, column_name: "id" }],
    "AS ref_schema": [
      { schema_name: "public", object_name: "orders", key_name: "fk", position: 1, column_name: "user_id", ref_schema: "public", ref_table: "users", ref_column: "id" },
      { schema_name: "public", object_name: "orders", key_name: "elsewhere", position: 1, column_name: "id", ref_schema: "other", ref_table: "x", ref_column: "id" },
    ],
  };
  const withRows = async <T>(value: object, fn: () => Promise<T>) => {
    process.env.FAKE_SQLGO_ROWS = JSON.stringify(value);
    try { return await withFake("ok", fn); } finally { delete process.env.FAKE_SQLGO_ROWS; }
  };

  test("rows become a catalog; keys to tables outside it are dropped", async () => {
    const raw = await withRows(rows, () => extractCatalog("postgres", { connection: "Pg" }, "shop"));
    const s = normalizeCatalog(raw, "pg.example.org");
    expect(s).toMatchObject({ dialect: "postgres", defaultSchema: "public", tables: [
      { name: "orders", comment: "Sales", columns: [{ name: "id", identity: true }, { name: "user_id", type: "varchar(20)", comment: "Buyer" }], foreignKeys: [{ columns: ["user_id"], table: "users", refColumns: ["id"] }] },
      { name: "users", primaryKey: ["id"], columns: [{ type: "timestamptz(3)" }] },
    ] });
    expect(s.tables[0]!.foreignKeys).toHaveLength(1);
  });
  test("a wrong or missing database is an error", async () => {
    await expect(withRows(rows, () => extractCatalog("postgres", { connection: "Pg" }, "nope"))).rejects.toThrow(/opens database shop, not nope/);
    await expect(withRows({ "AS database_name": [] }, () => extractCatalog("mysql", { connection: "My" }, "nope"))).rejects.toThrow(/nope does not exist/);
  });
  test("names that differ only in case make the schema case-sensitive", () => {
    const object = (name: string) => ({ schema: "public", name, kind: "table" as const, comment: null, columns: [{ name: "id", type: "int", nullable: true, identity: false, default: null, comment: null }], indexes: null, foreignKeys: null });
    const raw = { format: "schema-explorer/raw@1" as const, dialect: "postgres" as const, defaultSchema: "public", database: "d", serverVersion: "18", collation: null, modules: [] };
    expect(normalizeCatalog({ ...raw, objects: [object("Users")] }, null).caseSensitive).toBe(false);
    expect(normalizeCatalog({ ...raw, objects: [object("Users"), object("users")] }, null).caseSensitive).toBe(true);
  });
  test("SQLite files open read-only, and paths sqlgo would cut are refused", () => {
    expect(targetArgs({ file: "/data/my app.db" })).toEqual(["--dsn", "sqlite:////data/my%20app.db?mode=ro"]);
    expect(targetArgs({ file: "C:\\data\\a.db" })).toEqual(["--dsn", "sqlite:///C:/data/a.db?mode=ro"]);
    for (const file of ["/data/a#b.db", "/data/a?b.db", "/data/a%20b.db"]) expect(() => targetArgs({ file })).toThrow(/cannot open a SQLite path/);
  });
});
