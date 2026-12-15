// Raw catalog -> schema@1, plus validation for hand-filled schema@1 files.
import type { Dialect, Schema, SchemaColumn, SchemaTable, TableKey } from "./types.ts";
import type { RawCatalog, RawColumn } from "./extract.ts";
import { parseModules } from "./modules.ts";

export function tableKey(table: { schema: string; name: string }, defaultSchema: string): TableKey {
  return table.schema.toLowerCase() === defaultSchema.toLowerCase() ? table.name : `${table.schema}.${table.name}`;
}

export function mssqlType(c: RawColumn): string {
  const t = c.baseType;
  if (c.userType) return t;
  if (/^(n?varchar|n?char|varbinary|binary)$/i.test(t)) {
    const n = c.maxLength === -1 ? "max" : /^n/i.test(t) ? c.maxLength / 2 : c.maxLength;
    return `${t}(${n})`;
  }
  if (/^(decimal|numeric)$/i.test(t)) return `${t}(${c.precision},${c.scale})`;
  if (/^(datetime2|time|datetimeoffset)$/i.test(t) && c.scale !== 7) return `${t}(${c.scale})`;
  return t;
}

/** True when two tables, or two columns of one table, differ only in case: names must then match exactly. */
function hasCaseTwins(raw: RawCatalog): boolean {
  const twins = (names: string[]) => new Set(names.map((n) => n.toLowerCase())).size < names.length;
  return twins(raw.objects.map((o) => JSON.stringify([o.schema, o.name]))) || raw.objects.some((o) => twins((o.columns ?? []).map((c) => c.name)));
}

export function normalizeCatalog(raw: RawCatalog, server: string | null): Schema {
  const { defaultSchema } = raw;
  const keyOfName = (schema: string, name: string) => JSON.stringify([schema, name]).toLowerCase();
  const primaryKeys = new Map(raw.objects.map((o) => [keyOfName(o.schema, o.name), (o.indexes?.find((i) => i.primary)?.columns ?? []).map((c) => c.c)]));
  const tables: SchemaTable[] = raw.objects.map((o) => {
    const indexes = o.indexes ?? [];
    const pk = indexes.find((i) => i.primary);
    const primaryKey = (pk?.columns ?? []).map((c) => c.c);
    const pkSet = new Set(primaryKey);
    const columns: SchemaColumn[] = (o.columns ?? []).map((c) => {
      const column: SchemaColumn = { name: c.name, type: "type" in c ? c.type : mssqlType(c), nullable: !!c.nullable };
      if (c.identity) column.identity = true;
      if (pkSet.has(c.name)) column.pk = true;
      if (c.default != null) column.default = c.default;
      if (c.comment) column.comment = c.comment;
      return column;
    });
    const table: SchemaTable = {
      schema: o.schema,
      name: o.name,
      kind: o.kind,
      primaryKey,
      unique: indexes.filter((i) => i.unique && !i.primary).map((i) => (i.columns ?? []).map((c) => c.c)),
      columns,
      // A key into another database, or into a table this user cannot see, has no target on the page.
      foreignKeys: (o.foreignKeys ?? []).filter((f) => primaryKeys.has(keyOfName(f.refSchema, f.refTable))).map((f) => ({
        columns: (f.columns ?? []).map((c) => c.from),
        table: tableKey({ schema: f.refSchema, name: f.refTable }, defaultSchema),
        refColumns: (f.columns ?? []).map((c, i) => c.to ?? primaryKeys.get(keyOfName(f.refSchema, f.refTable))?.[i] ?? ""),
      })).filter((f) => f.refColumns.every(Boolean)),
    };
    if (o.comment) table.comment = o.comment;
    return table;
  });
  const caseSensitive = raw.collation ? /_CS_/i.test(raw.collation) : hasCaseTwins(raw);
  const { moduleJoins, discriminators } = parseModules(raw.modules, tables, defaultSchema, (t) => tableKey(t, defaultSchema), caseSensitive);
  return {
    format: "schema-explorer/schema@1",
    dialect: raw.dialect,
    server,
    database: raw.database,
    defaultSchema,
    caseSensitive,
    tables,
    moduleJoins,
    discriminators,
  };
}

/** Different tables that would share one key, such as dbo.[hr.Staff] and hr.Staff. */
export function keyCollisions(schema: Schema): string[] {
  const seen = new Map<string, SchemaTable>();
  const out: string[] = [];
  for (const t of schema.tables) {
    const key = tableKey(t, schema.defaultSchema), id = schema.caseSensitive ? key : key.toLowerCase();
    const other = seen.get(id);
    if (other) out.push(`[${other.schema}].[${other.name}] and [${t.schema}].[${t.name}] are both named ${key}`);
    else seen.set(id, t);
  }
  return out;
}

const dialects: Dialect[] = ["mssql", "postgres", "mysql", "sqlite", "file"];

/** Validates a schema@1 object (hand-filled or embedded). Returns errors; empty means valid. */
export function schemaErrors(input: unknown): string[] {
  const value = input as Partial<Schema> | null;
  const errors: string[] = [];
  const at = (path: string, message: string) => errors.push(`${path}: ${message}`);
  if (!value || typeof value !== "object") return ["schema: not an object"];
  if (value.format !== "schema-explorer/schema@1") at("format", 'must be "schema-explorer/schema@1"');
  if (!value.dialect || !dialects.includes(value.dialect)) at("dialect", `must be one of ${dialects.join(", ")}`);
  if (typeof value.database !== "string" || !value.database) at("database", "required string");
  if (value.server !== null && value.server !== undefined && typeof value.server !== "string") at("server", "string or null");
  if (typeof value.defaultSchema !== "string") at("defaultSchema", "required string (use \"dbo\", \"public\", or \"main\")");
  if (typeof value.caseSensitive !== "boolean") at("caseSensitive", "required boolean");
  if (!Array.isArray(value.tables) || !value.tables.length) at("tables", "required non-empty array");
  const keys = new Set<string>();
  for (const [i, t] of (Array.isArray(value.tables) ? value.tables : []).entries()) {
    const p = `tables[${i}]`;
    if (typeof t?.name !== "string" || !t.name) { at(p, "name required"); continue; }
    if (typeof t.schema !== "string") at(`${p}.schema`, "required string");
    if (t.kind !== "table" && t.kind !== "view") at(`${p}.kind`, 'must be "table" or "view"');
    const key = tableKey({ schema: String(t.schema ?? ""), name: t.name }, String(value.defaultSchema ?? "")).toLowerCase();
    if (keys.has(key)) at(p, `duplicate table ${t.name}`);
    keys.add(key);
    if (!Array.isArray(t.columns) || !t.columns.length) { at(`${p}.columns`, "required non-empty array"); continue; }
    const names = new Set<string>();
    for (const [j, c] of t.columns.entries()) {
      const cp = `${p}.columns[${j}]`;
      if (typeof c?.name !== "string" || !c.name) { at(cp, "name required"); continue; }
      if (names.has(c.name.toLowerCase())) at(cp, `duplicate column ${c.name}`);
      names.add(c.name.toLowerCase());
      if (typeof c.type !== "string" || !c.type) at(`${cp}.type`, "required string");
      if (typeof c.nullable !== "boolean") at(`${cp}.nullable`, "required boolean");
      for (const extra of Object.keys(c)) if (!["name", "type", "nullable", "identity", "pk", "default", "comment"].includes(extra)) at(`${cp}.${extra}`, "unknown field");
    }
    if (!Array.isArray(t.primaryKey)) at(`${p}.primaryKey`, "required array (may be empty)");
    else for (const k of t.primaryKey) if (!names.has(String(k).toLowerCase())) at(`${p}.primaryKey`, `unknown column ${k}`);
    if (!Array.isArray(t.unique)) at(`${p}.unique`, "required array of column arrays (may be empty)");
    if (!Array.isArray(t.foreignKeys)) at(`${p}.foreignKeys`, "required array (may be empty)");
    for (const extra of Object.keys(t)) if (!["schema", "name", "kind", "comment", "primaryKey", "unique", "columns", "foreignKeys"].includes(extra)) at(`${p}.${extra}`, "unknown field");
  }
  const columnsOf = new Map<string, Set<string>>();
  for (const t of Array.isArray(value.tables) ? value.tables : []) {
    if (typeof t?.name !== "string" || !Array.isArray(t.columns)) continue;
    columnsOf.set(tableKey({ schema: String(t.schema ?? ""), name: t.name }, String(value.defaultSchema ?? "")).toLowerCase(), new Set(t.columns.map((c) => String(c?.name).toLowerCase())));
  }
  for (const [i, t] of (Array.isArray(value.tables) ? value.tables : []).entries()) {
    for (const [k, fk] of (Array.isArray(t?.foreignKeys) ? t.foreignKeys : []).entries()) {
      if (!keys.has(String(fk?.table ?? "").toLowerCase())) errors.push(`tables[${i}].foreignKeys[${k}].table: unknown table ${fk?.table}`);
      if (!Array.isArray(fk?.columns) || !Array.isArray(fk?.refColumns) || fk.columns.length !== fk.refColumns.length || !fk.columns.length) errors.push(`tables[${i}].foreignKeys[${k}]: columns and refColumns must be equal-length non-empty arrays`);
      else {
        const own = new Set((Array.isArray(t.columns) ? t.columns : []).map((c) => String(c?.name).toLowerCase())), target = columnsOf.get(String(fk.table ?? "").toLowerCase());
        for (const c of fk.columns) if (!own.has(String(c).toLowerCase())) errors.push(`tables[${i}].foreignKeys[${k}].columns: unknown column ${c}`);
        for (const c of fk.refColumns) if (target && !target.has(String(c).toLowerCase())) errors.push(`tables[${i}].foreignKeys[${k}].refColumns: ${fk.table} has no column ${c}`);
      }
    }
  }
  if (!Array.isArray(value.moduleJoins)) at("moduleJoins", "required array (use [])");
  else for (const [i, j] of value.moduleJoins.entries()) if (typeof j?.from !== "string" || typeof j.to !== "string" || typeof j.module !== "string") at(`moduleJoins[${i}]`, 'must be {"from": "Table.column", "to": "Table.column", "module": "name"}');
  if (!value.discriminators || typeof value.discriminators !== "object" || Array.isArray(value.discriminators)) at("discriminators", "required object (use {})");
  for (const extra of Object.keys(value)) if (!["format", "dialect", "server", "database", "defaultSchema", "caseSensitive", "tables", "moduleJoins", "discriminators"].includes(extra)) at(extra, "unknown field");
  return errors;
}
