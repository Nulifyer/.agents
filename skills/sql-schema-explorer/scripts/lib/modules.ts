// Parse view/procedure/function text into join evidence and discriminator values. Module text never leaves this step.
// Uses the shared SQL parser: aliases, composite ON/WHERE pairs, derived tables, CTE chains, one-level temp lineage,
// and single-quoted dynamic SQL. Composite pairs are emitted as separate single-column moduleJoins.
import { getOrAdd, lastPart, need, tableOfRef } from "./lookup.ts";
import type { ColumnKey, SchemaTable, TableKey } from "./types.ts";
import { parseSqlDeep, type SqlCatalog, type SqlTable } from "./code/sql.ts";

export interface ModuleText { schema: string; name: string; definition: string | null }

export function parseModules(
  modules: ModuleText[],
  tables: SchemaTable[],
  defaultSchema: string,
  keyOf: (t: SchemaTable) => TableKey,
  caseSensitive = false,
): { moduleJoins: { from: ColumnKey; to: ColumnKey; module: string }[]; discriminators: Record<ColumnKey, string[]> } {
  const norm = (s: string) => (caseSensitive ? s : s.toLowerCase());
  const index = new Map<string, { info: SqlTable; table: SchemaTable }>();
  for (const table of tables) {
    const info: SqlTable = { key: keyOf(table), kind: table.kind, columns: new Map(table.columns.map((c) => [norm(c.name), c.name])) };
    index.set(norm(`${table.schema}.${table.name}`), { info, table });
    if (norm(table.schema) === norm(defaultSchema) || !index.has(norm(table.name))) index.set(norm(table.name), { info, table });
  }
  const byKey = new Map([...index.values()].map((v) => [v.info.key, v.table]));
  const cat: SqlCatalog = { table: (name) => index.get(norm(name))?.info ?? index.get(norm(name.split(".").slice(-2).join(".")))?.info, norm };
  const tableOf = (c: ColumnKey) => need(byKey, tableOfRef(c));
  const isKey = (c: ColumnKey) => {
    const t = tableOf(c);
    const col = norm(lastPart(c));
    return [t.primaryKey, ...t.unique].some((k) => k.some((x) => norm(x) === col)) || (!t.primaryKey.length && !t.unique.length && /^id$/i.test(lastPart(c)));
  };
  const hasKey = (c: ColumnKey) => { const t = tableOf(c); return t.primaryKey.length > 0 || t.unique.length > 0; };

  const joins = new Map<string, { from: ColumnKey; to: ColumnKey; module: string }>();
  const discriminators = new Map<ColumnKey, Set<string>>();
  const sorted = [...modules].sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`));
  for (const module of sorted) {
    if (!module.definition) continue;
    const moduleName = norm(module.schema) === norm(defaultSchema) ? module.name : `${module.schema}.${module.name}`;
    const parsed = parseSqlDeep(module.definition, cat);
    for (const st of parsed.statements) {
      for (const p of st.pairs) {
        const ka = isKey(p.a), kb = isKey(p.b);
        if (ka && kb) continue; // key = key: 1:1 or self-identity, not a reference
        const [from, to] = ka !== kb ? (kb ? [p.a, p.b] : [p.b, p.a]) : hasKey(p.a) !== hasKey(p.b) ? (hasKey(p.b) ? [p.a, p.b] : [p.b, p.a]) : p.a < p.b ? [p.b, p.a] : [p.a, p.b];
        const id = norm(`${from}->${to}`);
        if (!joins.has(id)) joins.set(id, { from, to, module: moduleName });
      }
      for (const l of st.literals) {
        const t = tableOf(l.column);
        const col = lastPart(l.column);
        if (!/type$/i.test(col)) continue;
        const stem = col.replace(/_?type$/i, "").toLowerCase();
        if (!t.columns.some((c) => /id$/i.test(c.name) && c.name.replace(/_?id$/i, "").toLowerCase() === stem)) continue;
        const set = getOrAdd(discriminators, l.column, () => new Set());
        for (const v of l.values) set.add(v);
      }
    }
  }
  const moduleJoins = [...joins.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const out: Record<ColumnKey, string[]> = {};
  for (const [key, values] of [...discriminators].sort(([a], [b]) => (a < b ? -1 : 1))) if (values.size) out[key] = [...values].sort();
  return { moduleJoins, discriminators: out };
}
