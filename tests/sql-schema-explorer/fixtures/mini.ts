// Small schema@1 builder for tests.
import type { Schema, SchemaColumn, SchemaTable } from "../../../skills/sql-schema-explorer/scripts/lib/types.ts";

type ColSpec = string | [string, string, boolean?];

export function table(name: string, columns: ColSpec[], extra: Partial<SchemaTable> = {}): SchemaTable {
  const cols: SchemaColumn[] = columns.map((c) => {
    const [n, type, nullable] = typeof c === "string" ? [c, /id$/i.test(c) ? "int" : "nvarchar(50)", true] : c;
    const col: SchemaColumn = { name: n, type, nullable: nullable ?? true };
    if (/^id$/i.test(n)) { col.pk = true; col.nullable = false; }
    return col;
  });
  return { schema: "dbo", name, kind: "table", primaryKey: cols.filter((c) => c.pk).map((c) => c.name), unique: [], columns: cols, foreignKeys: [], ...extra };
}

export function mini(tables?: SchemaTable[]): Schema {
  return {
    format: "schema-explorer/schema@1",
    dialect: "mssql",
    server: "SQL1.example.org",
    database: "db1",
    defaultSchema: "dbo",
    caseSensitive: false,
    tables: tables ?? [
      table("Albums", ["id", "name", "created_by"]),
      table("Album_Photo", ["album", "photo", "sequence"]),
      table("Photos", ["id", "name", "created_by", "maybe_album"]),
      table("Employees", ["id", "name"]),
      table("Tasks", ["id", "object_type", "object_id", "owner"]),
      table("temp_x", ["a", "b"]),
      { ...table("vPhotos", ["id", "name"]), kind: "view", primaryKey: [] },
    ],
    moduleJoins: [],
    discriminators: {},
  };
}
