// Test doubles for the analyze/layout/render modules.
import type { Analysis, AnalyzeOptions, ColumnKey, MapLayout, Payload, Ref, Schema, TableKey } from "../../../skills/sql-schema-explorer/scripts/lib/types.ts";

const key = (s: Schema, t: { schema: string; name: string }) => (t.schema === s.defaultSchema ? t.name : `${t.schema}.${t.name}`);

export function analyze(schema: Schema, opts: AnalyzeOptions): Analysis {
  const ignore = new Set([...opts.ignore].map((x) => x.toLowerCase()));
  const tables = schema.tables.filter((t) => t.kind === "table");
  const keys = tables.map((t) => key(schema, t));
  const temporary = keys.filter((k) => /^temp_/i.test(k)).length ? [{ pattern: "temp_*", tables: keys.filter((k) => /^temp_/i.test(k)) }] : [];
  const kinds: Analysis["kinds"] = {};
  for (const t of tables) kinds[key(schema, t)] = t.name.includes("_") && !/^temp_/i.test(t.name) ? "junction" : "entity";
  const byPrefix = new Map<string, { name: TableKey; tier: "high" | "medium" | "low"; rule: string }[]>();
  for (const k of keys) {
    if (ignore.has(k.toLowerCase())) continue;
    const head = k.split("_")[0]!.replace(/s$/, "");
    const area = `${head}s`;
    byPrefix.set(area, [...(byPrefix.get(area) ?? []), { name: k, tier: k.includes("_") ? "medium" : "high", rule: "prefix" }]);
  }
  const joins: Analysis["joins"] = [];
  const polymorphic: Analysis["polymorphic"] = [];
  for (const t of tables) {
    const k = key(schema, t);
    for (const c of t.columns) {
      if (/^object_?id$/i.test(c.name)) { polymorphic.push({ column: `${k}.${c.name}`, by: t.columns.find((x) => /object_?type/i.test(x.name))?.name ?? null }); continue; }
      if (/^created_by$/i.test(c.name)) { const emp = keys.find((x) => /^employees$/i.test(x)); if (emp) joins.push({ from: `${k}.${c.name}`, to: [`${emp}.id`], tier: "medium", rule: "audit", evidence: ["name"] }); continue; }
      if (/^maybe_/i.test(c.name)) { const target = keys.find((x) => x.toLowerCase() === `${c.name.slice(6).toLowerCase()}s`); if (target) joins.push({ from: `${k}.${c.name}`, to: [`${target}.id`], tier: "low", rule: "last-word", evidence: ["name"] }); continue; }
      const target = keys.find((x) => x.toLowerCase() === `${c.name.toLowerCase()}s`);
      if (target && target !== k) joins.push({ from: `${k}.${c.name}`, to: [`${target}.id`], tier: "high", rule: "stem", evidence: ["name"] });
    }
  }
  // Code evidence: stored tier wins; else ORM or >= 2 statements -> high, 1 statement -> medium, 0 -> low.
  const byFrom = new Map<string, Analysis["joins"][number]>();
  for (const j of opts.code?.joins ?? []) {
    const tier = j.tier ?? (j.source === "orm" || j.statements >= 2 ? "high" : j.statements === 1 ? "medium" : "low");
    const companions = j.with ?? j.from.slice(1).map((f, i) => [f.slice(f.lastIndexOf(".") + 1), j.to[i + 1]!.slice(j.to[i + 1]!.lastIndexOf(".") + 1)] as [string, string]);
    const prev = byFrom.get(j.from[0]!);
    if (prev?.to.includes(j.to[0]!)) continue;
    if (prev) { prev.to.push(j.to[0]!); delete prev.with; continue; }
    byFrom.set(j.from[0]!, { from: j.from[0]!, to: [j.to[0]!], tier, rule: "code", evidence: ["code"], ...(companions.length ? { with: companions } : {}) });
  }
  joins.push(...byFrom.values());
  const rows = keys.filter((k) => !ignore.has(k.toLowerCase()) && !k.includes("_")).slice(0, 3);
  return { kinds, temporary, areas: [...byPrefix].map(([name, t]) => ({ name, tables: t })), joins, polymorphic, mapRows: rows.length ? [rows] : [], linkDescriptions: Object.fromEntries(keys.filter((k) => k.includes("_") && !/^temp_/i.test(k)).map((k) => [k, `Links ${k}.`])) };
}

export function layoutMap(rows: TableKey[][], refs: Ref[], opts: { labels?: Record<ColumnKey, string>; hide?: ColumnKey[] } = {}): MapLayout {
  const nodes = rows.flatMap((row, r) => row.map((table, i) => ({ table, x: i * 120, y: r * 110, w: 100 })));
  const set = new Set(nodes.map((n) => n.table));
  const edges = refs.filter((ref) => set.has(ref.from[0]) && set.has(ref.to[0]![0]) && ref.from[0] !== ref.to[0]![0] && !(opts.hide ?? []).includes(ref.from.join(".")))
    .map((ref) => ({ from: ref.from[0], to: ref.to[0]![0], label: opts.labels?.[ref.from.join(".")] ?? ref.from[1], poly: !!ref.poly, d: "M0 0", lx: 0, ly: 0 }));
  return { viewBox: [860, Math.max(1, rows.length) * 110], nodes, edges, paths: rows };
}

export function render(payload: Payload): string {
  const json = JSON.stringify(payload).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><script>try{}catch{}</script><title>t</title></head><body><button type="button" class="theme-toggle" aria-label="Switch to dark theme">x</button><script type="application/json" id="schema-data">${json}</script><script>const data=JSON.parse(document.getElementById('schema-data').textContent);</script></body></html>`;
}
