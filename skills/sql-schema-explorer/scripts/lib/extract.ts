// Live catalog extraction through sqlgo. SQL Server returns one JSON document; the other engines return plain rows per section.
import { readFileSync } from "node:fs";
import { need } from "./lookup.ts";
import { execDocument, execRows, type Row, SqlgoError, type Target } from "./sqlgo.ts";
import type { LiveDialect } from "./types.ts";

export interface RawColumn {
  ordinal: number; name: string; baseType: string; userType: boolean; maxLength: number; precision: number; scale: number;
  nullable: boolean; identity: boolean; computed: boolean; default: string | null; comment: string | null;
}
/** Column from an engine that reports the full type text itself. */
export interface TypedColumn { name: string; type: string; nullable: boolean; identity: boolean; default: string | null; comment: string | null }
export interface RawObject {
  schema: string; name: string; kind: "table" | "view"; comment: string | null;
  columns: (RawColumn | TypedColumn)[] | null;
  indexes: { name: string; primary: boolean; unique: boolean; columns: { c: string }[] | null }[] | null;
  foreignKeys: { name: string; refSchema: string; refTable: string; /** `to` is null when the engine means the target's primary key. */ columns: { from: string; to: string | null }[] | null }[] | null;
}
export interface RawModule { schema: string; name: string; type: string; definition: string | null }
export interface RawCatalog {
  format: "schema-explorer/raw@1";
  dialect: LiveDialect;
  defaultSchema: string;
  database: string;
  serverVersion: string;
  collation: string | null;
  objects: RawObject[];
  modules: RawModule[];
}

function checkDatabaseName(database: string) {
  if (!database || !/^[\w\- .$#@]+$/.test(database)) throw new SqlgoError(`unsupported database name: ${JSON.stringify(database)}`);
}

export function mssqlBatch(database: string): string {
  checkDatabaseName(database);
  const query = readFileSync(new URL("../queries/mssql.sql", import.meta.url), "utf8");
  return `USE [${database.replaceAll("]", "]]")}];\n${query}`;
}

export function checkMssqlDocument(value: unknown, database: string): RawCatalog {
  const doc = value as Partial<RawCatalog> | null;
  if (!doc || typeof doc !== "object" || typeof doc.database !== "string") throw new SqlgoError("catalog document has no database name");
  if (doc.database.toLowerCase() !== database.toLowerCase()) throw new SqlgoError(`connected to database ${doc.database}, not ${database}`);
  const objects: RawObject[] = Array.isArray(doc.objects) ? doc.objects : [];
  if (!objects.some((o) => o.kind === "table")) throw new SqlgoError(`database ${doc.database} has no user tables; check --database`);
  return {
    format: "schema-explorer/raw@1",
    dialect: "mssql",
    defaultSchema: "dbo",
    database: doc.database,
    serverVersion: String(doc.serverVersion ?? ""),
    collation: doc.collation ?? null,
    objects,
    modules: Array.isArray(doc.modules) ? doc.modules : [],
  };
}

type Section = "info" | "objects" | "columns" | "keys" | "foreign_keys" | "modules";
const SECTIONS: Section[] = ["info", "objects", "columns", "keys", "foreign_keys", "modules"];

/** The statements of queries/<dialect>.sql by section, with `:database` replaced for MySQL. */
export function catalogSections(dialect: Exclude<LiveDialect, "mssql">, database: string): Record<Section, string> {
  if (dialect === "mysql") checkDatabaseName(database);
  const text = readFileSync(new URL(`../queries/${dialect}.sql`, import.meta.url), "utf8");
  const parts = new Map(text.split(/^-- name: /m).slice(1).map((part) => [part.slice(0, part.indexOf("\n")).trim(), part.slice(part.indexOf("\n") + 1).trim()]));
  return Object.fromEntries(SECTIONS.map((s) => [s, need(parts, s).replaceAll(":database", () => `'${database}'`)])) as Record<Section, string>;
}

/** Assembles the raw catalog from section rows. sqlgo prints every value as text and NULL as "". */
export function assembleCatalog(dialect: Exclude<LiveDialect, "mssql">, rows: Record<Section, Row[]>, database: string): RawCatalog {
  const [info] = rows.info;
  if (!info) throw new SqlgoError(`database ${database} does not exist on this server, or the connection's user cannot see it`);
  const name = info.database_name || database;
  if (name.toLowerCase() !== database.toLowerCase()) throw new SqlgoError(`the connection opens database ${name}, not ${database}; use a saved connection whose database is ${database}`);
  const id = (schema: string | undefined, object: string | undefined) => JSON.stringify([schema, object]);
  const group = (list: Row[], key: (r: Row) => string) => { const out = new Map<string, Row[]>(); for (const r of list) { const k = key(r); const g = out.get(k); if (g) g.push(r); else out.set(k, [r]); } return out; };
  const ofObject = (r: Row) => id(r.schema_name, r.object_name);
  const columns = group(rows.columns, ofObject), keys = group(rows.keys, ofObject), fks = group(rows.foreign_keys, ofObject);
  const objects = rows.objects.map((o): RawObject => ({
    schema: o.schema_name ?? "", name: o.object_name ?? "", kind: o.kind === "view" ? "view" : "table", comment: o.comment || null,
    columns: (columns.get(ofObject(o)) ?? []).map((c) => ({ name: c.column_name ?? "", type: shortType(c.data_type ?? ""), nullable: c.nullable === "1", identity: c.is_identity === "1", default: c.default_value || null, comment: c.comment || null })),
    indexes: [...group(keys.get(ofObject(o)) ?? [], (k) => k.key_name ?? "").entries()].map(([key, cols]) => ({ name: key, primary: cols[0]?.is_primary === "1", unique: true, columns: cols.map((c) => ({ c: c.column_name ?? "" })) })),
    foreignKeys: [...group(fks.get(ofObject(o)) ?? [], (k) => k.key_name ?? "").entries()].map(([key, cols]) => ({ name: key, refSchema: cols[0]?.ref_schema ?? "", refTable: cols[0]?.ref_table ?? "", columns: cols.map((c) => ({ from: c.column_name ?? "", to: c.ref_column || null })) })),
  }));
  if (!objects.some((o) => o.kind === "table")) throw new SqlgoError(`database ${name} has no user tables that this connection can see; check --database`);
  return {
    format: "schema-explorer/raw@1",
    dialect,
    defaultSchema: info.default_schema ?? "",
    database: name,
    serverVersion: info.server_version ?? "",
    collation: null,
    objects,
    modules: rows.modules.map((m) => ({ schema: m.schema_name ?? "", name: m.module_name ?? "", type: m.module_type ?? "", definition: m.definition || null })),
  };
}

/** Common short spellings of the long PostgreSQL type names; an untyped SQLite column accepts any value. */
export function shortType(type: string): string {
  return type.replace(/^character varying/, "varchar").replace(/^character\b/, "char").replace(/^(timestamp|time)(\(\d\))? without time zone/, "$1$2").replace(/^(timestamp|time)(\(\d\))? with time zone/, "$1tz$2") || "any";
}

/** Reads the catalog of one database. `database` is the name to expect; for SQLite it is the file name. */
export async function extractCatalog(dialect: LiveDialect, target: Target, database: string): Promise<RawCatalog> {
  if (dialect === "mssql") return checkMssqlDocument(await execDocument(target, mssqlBatch(database)), database);
  const sql = catalogSections(dialect, database);
  const rows = {} as Record<Section, Row[]>;
  for (const section of SECTIONS) {
    rows[section] = await execRows(target, sql[section]);
    if (section === "info" && !rows.info.length) break;
  }
  return assembleCatalog(dialect, rows, database);
}
