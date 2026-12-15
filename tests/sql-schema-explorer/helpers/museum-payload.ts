// Builds a realistic Payload from the hand MUSEUM fixture for template, render, and layout tests.
import type { Payload, Ref, Schema } from "../../../skills/sql-schema-explorer/scripts/lib/types";
import { layoutMap } from "../../../skills/sql-schema-explorer/scripts/lib/layout";

type Fixture = {
  schema: Schema; areas: Record<string, string[]>; refs: { from: string; to: string[]; by?: string; when?: Record<string, string> }[];
  descriptions: Record<string, string>; notes: Record<string, string>; mapRows: string[][];
};
export const fixtureUrl = new URL("../fixtures/museum-hand.json", import.meta.url);
export const loadFixture = async (): Promise<Fixture> => Bun.file(fixtureUrl).json();
const split = (key: string): [string, string] => { const i = key.lastIndexOf("."); return [key.slice(0, i), key.slice(i + 1)]; };

export function handRefs(fx: Fixture): Ref[] {
  return fx.refs.map((r) => {
    const ref: Ref = { from: split(r.from), to: r.to.map(split), kind: /\.(created_by|updated_by|locked_by|AddedBy)$/.test(r.from) ? "inferred" : "confirmed" };
    if (r.by) { ref.poly = true; ref.by = r.by; if (r.when) ref.when = r.when; }
    return ref;
  });
}

/** A payload shaped like A's resolver output, with one view and one temporary table added to exercise the auto areas. */
export async function museumPayload(dialect: "mssql" | "file" = "mssql"): Promise<Payload> {
  const fx = await loadFixture();
  const areaOf = new Map<string, string>();
  for (const [a, names] of Object.entries(fx.areas)) for (const n of names) areaOf.set(n, a);
  const refs = handRefs(fx);
  const tables: Payload["tables"] = fx.schema.tables.map((t) => ({
    name: t.name, area: areaOf.get(t.name)!, kind: "table" as const, description: fx.descriptions[t.name] ?? "",
    pk: t.primaryKey,
    columns: t.columns.map((c) => [c.name, c.type, c.nullable ? 1 : 0, fx.notes[`${t.name}.${c.name}`] ?? ""] as [string, string, 0 | 1, string]),
  }));
  tables.push({ name: "vw_ArtifactsOnShow", area: "Views", kind: "view", description: "", pk: [], columns: [["artifact_id", "int", 0, ""], ["display_name", "nvarchar(255)", 1, ""], ["cover_image", "varchar(50)", 1, ""]] });
  tables.push({ name: "temp_loanBackfill", area: "Temporary data", kind: "table", temporary: true, description: "", pk: [], columns: [["task", "int", 1, ""], ["status", "int", 1, ""], ["saved_on", "datetime", 1, ""]] });
  refs.push({ from: ["vw_ArtifactsOnShow", "artifact_id"], to: [["Artifacts", "id"]], kind: "inferred" });
  refs.push({ from: ["temp_loanBackfill", "task"], to: [["Tasks", "id"]], kind: "inferred" });
  const areas: Payload["areas"] = [...Object.entries(fx.areas).map(([name, ts]) => ({ name, tables: ts })),
    { name: "Views", tables: ["vw_ArtifactsOnShow"], auto: "views" as const }, { name: "Temporary data", tables: ["temp_loanBackfill"], auto: "temporary" as const }];
  const labels = { "Tasks.object_id": "object_id (artifact, exhibit, or tour)" };
  const hide = ["Artifacts.cover_image"];
  return {
    format: "schema-explorer/payload@1",
    title: "MUSEUM database schema",
    generated: dialect === "file"
      ? { dialect: "file", server: null, database: "museum-hand", user: "tester", at: "2026-12-08T14:05:00.000Z" }
      : { dialect: "mssql", server: "db.example.test", database: "museumdb", user: "tester", at: "2026-12-08T14:05:00.000Z" },
    fingerprint: "0000000000000000000000000000000000000000",
    overlay: { version: 1, title: "MUSEUM database schema", source: { kind: "file", path: "museum-hand.json" }, areas: fx.areas, map: { rows: fx.mapRows, labels, hide } },
    snapshot: fx.schema,
    areas,
    tables,
    refs,
    map: layoutMap(fx.mapRows, refs, { labels, hide }),
    counts: { tables: tables.length, columns: tables.reduce((n, t) => n + t.columns.length, 0) },
  };
}
