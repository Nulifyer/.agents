// Code evidence scanner: walks code roots, extracts SQL joins and the relationships that models and query builders state,
// resolves them against the catalog, dedupes copies by normalized statement, and returns evidence with sites.
import { basename } from "node:path";
import type { CodeEvidence, ColumnKey, Schema, TableKey } from "../types.ts";
import { getOrAdd, itemAt, lastPart, need, splitRef, tableOfRef } from "../lookup.ts";
import { Catalog } from "../overlay.ts";
import { findMentions } from "./mentions.ts";
import { extractSqlLinqer } from "./orm-sqllinqer.ts";
import { readModels } from "./readers/index.ts";
import { type CodeSite, matchFindings } from "./relations.ts";
import { parseSqlDeep, type SqlCatalog, type SqlTable } from "./sql.ts";
import { sqlUnits } from "./literals.ts";
import { walkCode, type WalkSource } from "./walk.ts";

export type CodeJoin = CodeEvidence["joins"][number] & { sites: CodeSite[] };
export interface CodeScan {
  joins: CodeJoin[];
  discriminators: Record<ColumnKey, string[]>;
  usage: Record<TableKey, number>;
  docs: Record<TableKey, string>;
  files: Record<string, number>;
  skipped: { path: string; reason: string }[];
  /** Relationships in code between known tables whose columns were not found. */
  unmatched: { text: string; site: CodeSite }[];
  /** Tables that a polymorphic column may point at, from models. */
  polymorphic: Record<ColumnKey, TableKey[]>;
  /** Best code sites per reference-like column, by `mentionKey`. */
  mentions: Record<string, CodeSite[]>;
  stats: { files: number; units: number; statements: number; duplicateStatements: number; pairs: number; unresolvedTemp: number; /** Relationships that each tool states, and those found in the database. */ tools: Record<string, { stated: number; matched: number }>; ms: number };
}

export function codeEvidence(scan: CodeScan): CodeEvidence {
  return { joins: scan.joins.map(({ sites: _sites, ...j }) => j), discriminators: scan.discriminators, usage: scan.usage, docs: scan.docs };
}

type ColumnPair = [ColumnKey, ColumnKey];
/** `alone`: statements that join on this pair only, not as part of a composite. */
interface PairEvidence { a: ColumnKey; b: ColumnKey; statements: Set<string>; alone: Set<string>; sites: CodeSite[]; order: number }
interface CompositeEvidence { pairs: ColumnPair[]; statements: Set<string>; sites: CodeSite[] }
/** The same id for both orders of a pair. */
const pairId = (p: ColumnPair) => [...p].sort().join("|");
/** dbt models: `{{ ref('orders') }}` and `{{ source('shop', 'orders') }}` become table names; other templating is blanked. */
const plainDbt = (sql: string) => (sql.includes("{{") || sql.includes("{%") ? sql.replace(/\{\{[^}]*?\b(?:ref|source)\s*\((?:[^()]*,)?\s*(["'])([\w.]+)\1\s*\)[^}]*\}\}|\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\{#[\s\S]*?#\}/g, (m, _quote, name?: string) => name ?? m.replace(/[^\n]/g, " ")) : sql);
const goodValue = (v: string) => v.length > 0 && !/[+@]/.test(v) && v.trim() === v;

export function scanCode(schema: Schema, sources: WalkSource[], opts: { read?: (abs: string) => Uint8Array } = {}): CodeScan {
  const t0 = performance.now();
  const cat = new Catalog(schema);
  const sqlCat: SqlCatalog = {
    table: (name) => {
      const e = cat.table(name) ?? (name.includes(".") ? cat.table(name.split(".").slice(1).join(".")) ?? cat.table(lastPart(name)) : undefined);
      return e ? ({ key: e.key, kind: e.table.kind, columns: e.columns } satisfies SqlTable) : undefined;
    },
    norm: (s) => cat.norm(s),
  };
  const walk = walkCode(sources, opts.read);
  const stats: CodeScan["stats"] = { files: walk.files.length, units: 0, statements: 0, duplicateStatements: 0, pairs: 0, unresolvedTemp: 0, tools: {}, ms: 0 };

  // Key columns: catalog PK/unique members; ORM keys added below.
  const keys = new Set<string>();
  for (const e of cat.entries) for (const k of [e.table.primaryKey, ...e.table.unique]) for (const c of k) keys.add(cat.norm(`${e.key}.${c}`));
  const singleKey = new Map<TableKey, string>();
  const firstKey = new Map<TableKey, string>();
  for (const e of cat.entries) {
    const single = e.table.primaryKey.length === 1 ? e.table.primaryKey[0] : e.table.unique.find((u) => u.length === 1)?.[0];
    if (single) singleKey.set(e.key, single);
    const [first] = (e.table.primaryKey.length > 1 ? e.table.primaryKey : e.table.unique.find((u) => u.length > 1)) ?? [];
    if (first) firstKey.set(e.key, first);
  }

  const seen = new Set<string>();
  const pairs = new Map<string, PairEvidence>();
  const composites = new Map<string, CompositeEvidence>();
  const usage = new Map<TableKey, Set<string>>();
  const literalValues = new Map<ColumnKey, Set<string>>();
  let order = 0;
  const addSite = (sites: CodeSite[], site: CodeSite) => { if (sites.length < 3 && !sites.some((s) => s.path === site.path && s.line === site.line)) sites.push(site); };

  /** Records the column pairs of one statement; pairs of one clause between the same two tables are a composite. */
  const addPairs = (statement: string, site: CodeSite, clauses: ColumnPair[][]) => {
    for (const clause of clauses) {
      const list: ColumnPair[] = [];
      for (const pair of clause) {
        stats.pairs++;
        const [a, b]: ColumnPair = pair[0] <= pair[1] ? pair : [pair[1], pair[0]];
        const entry = getOrAdd(pairs, pairId([a, b]), (): PairEvidence => ({ a, b, statements: new Set(), alone: new Set(), sites: [], order: order++ }));
        entry.statements.add(statement);
        addSite(entry.sites, site);
        if (!list.some(([x, y]) => x === a && y === b)) list.push([a, b]);
      }
      const standsAlone = (p: ColumnPair) => need(pairs, pairId(p)).alone.add(statement);
      const byTables = new Map<string, ColumnPair[]>();
      for (const p of list) {
        const tables = p.map(tableOfRef).sort();
        if (tables[0] === tables[1]) standsAlone(p);
        else getOrAdd(byTables, tables.join("|"), () => []).push(p);
      }
      for (const set of byTables.values()) {
        const [first, ...more] = set;
        if (first && !more.length) { standsAlone(first); continue; }
        const c = getOrAdd(composites, set.map((p) => p.join("=")).sort().join("&"), (): CompositeEvidence => ({ pairs: set, statements: new Set(), sites: [] }));
        c.statements.add(statement);
        addSite(c.sites, site);
      }
    }
  };

  const ingest = (text: string, path: string, baseLine: number) => {
    stats.units++;
    const parsed = parseSqlDeep(text, sqlCat);
    stats.unresolvedTemp += parsed.unresolvedTemp;
    for (const st of parsed.statements) {
      if (seen.has(st.hash)) { stats.duplicateStatements++; continue; }
      seen.add(st.hash);
      stats.statements++;
      const site = { path, line: baseLine + st.line - 1 };
      for (const t of st.tables) getOrAdd(usage, t, () => new Set()).add(st.hash);
      for (const l of st.literals) for (const v of l.values) if (goodValue(v)) getOrAdd(literalValues, l.column, () => new Set()).add(v);
      const groups = new Map<number, ColumnPair[]>();
      for (const p of st.pairs) getOrAdd(groups, p.group, () => []).push([p.a, p.b]);
      addPairs(st.hash, site, [...groups.values()]);
    }
  };

  for (const f of walk.files) {
    if (f.ext === ".sql") ingest(plainDbt(f.text), f.abs, 1);
    else for (const unit of sqlUnits(f.text, f.ext)) ingest(unit.text, f.abs, unit.line);
  }

  // Models, migrations, and query builders.
  const ormJoins = new Map<string, CodeJoin>();
  const docs: Record<TableKey, string> = {};
  const ormDiscriminators = new Map<ColumnKey, Set<string>>();
  const addRelation = (from: ColumnKey[], to: ColumnKey[], site: CodeSite) => {
    const entry = getOrAdd(ormJoins, `${from.join(",")}>${to.join(",")}`, (): CodeJoin => ({ from, to, source: "orm", statements: 0, sites: [] }));
    if (!entry.sites.some((s) => s.path === site.path && s.line === site.line)) entry.statements++;
    addSite(entry.sites, site);
  };
  const linqerFiles = walk.files.filter((f) => f.ext === ".cs" && /\bSql(?:Table|Column|OneTo|ManyTo|BiDirectional)/.test(f.text));
  if (linqerFiles.length) {
    const orm = extractSqlLinqer(walk.files.filter((f) => f.ext === ".cs").map((f) => ({ path: f.abs, text: f.text })));
    const col = (t: string, c: string, s?: string): ColumnKey | undefined => {
      const e = sqlCat.table(s ? `${s}.${t}` : t) ?? sqlCat.table(t);
      const name = e?.columns.get(cat.norm(c));
      return e && name && e.kind === "table" ? `${e.key}.${name}` : undefined;
    };
    for (const t of orm.tables) {
      const e = sqlCat.table(t.schema ? `${t.schema}.${t.table}` : t.table) ?? sqlCat.table(t.table);
      if (!e) continue;
      getOrAdd(usage, e.key, () => new Set()).add(`orm:${t.cls}`);
      if (t.pk) { const k = col(t.table, t.pk, t.schema); if (k) keys.add(cat.norm(k)); }
    }
    let matched = 0;
    for (const j of orm.joins) {
      const from = j.from.flatMap(([t, c]) => col(t, c) ?? []), to = j.to.flatMap(([t, c]) => col(t, c) ?? []);
      if (!from.length || from.length !== j.from.length || to.length !== j.to.length || from.length !== to.length) continue;
      matched++;
      addRelation(from, to, j.site);
    }
    Object.assign(stats.tools, { SqlLinqer: { stated: orm.joins.length, matched } });
    for (const d of orm.discriminators) {
      const k = col(d.column[0], d.column[1]);
      if (k) for (const v of d.values) if (goodValue(v)) getOrAdd(ormDiscriminators, k, () => new Set()).add(v);
    }
    for (const [t, text] of Object.entries(orm.docs)) { const e = sqlCat.table(t); if (e && text.trim()) docs[e.key] = text.trim(); }
  }
  const models = matchFindings(cat, readModels(walk.files.map((f) => ({ path: f.abs, ext: f.ext, text: f.text }))));
  for (const t of models.tables) {
    getOrAdd(usage, t.key, () => new Set()).add(`orm:${t.model}`);
    if (t.doc) docs[t.key] ??= t.doc;
  }
  for (const r of models.relations) addRelation(r.from, r.to, r.site);
  for (const c of models.comparisons) {
    // A query-builder join counts like one SQL statement; a copied file repeats the line, not only the pair.
    const id = `${c.pairs.map((p) => [...p].sort().join("=")).sort().join("&")}@${basename(c.site.path)}:${c.site.line}`;
    if (seen.has(id)) continue;
    seen.add(id);
    addPairs(id, c.site, [c.pairs]);
    for (const t of new Set(c.pairs.flat().map(tableOfRef))) getOrAdd(usage, t, () => new Set()).add(id);
  }
  Object.assign(stats.tools, models.tools);

  // Orientation: the side with the stronger key is the target; else the side whose table has a declared key; else lexical.
  /** 2: a key on its own, 1: part of a composite key (often a link table's reference), 0: no key. */
  const keyRank = (c: ColumnKey): number => {
    const e = cat.table(tableOfRef(c)), same = (name: string | undefined) => name !== undefined && cat.norm(name) === cat.norm(lastPart(c));
    if (!e) return 0;
    if ([e.table.primaryKey, ...e.table.unique].some((k) => k.length === 1 && same(k[0]))) return 2;
    if (keys.has(cat.norm(c))) return e.table.primaryKey.length ? 1 : 2;
    return !e.table.primaryKey.length && !e.table.unique.length && /^id$/i.test(lastPart(c)) ? 2 : 0; // undeclared key named id
  };
  const hasKey = (c: ColumnKey) => { const e = cat.table(tableOfRef(c)); return !!e && (e.table.primaryKey.length > 0 || e.table.unique.length > 0); };
  const orient = (a: ColumnKey, b: ColumnKey): [ColumnKey, ColumnKey] => {
    if (keyRank(a) !== keyRank(b)) return keyRank(b) > keyRank(a) ? [a, b] : [b, a];
    if (hasKey(a) !== hasKey(b)) return hasKey(b) ? [a, b] : [b, a];
    return a < b ? [b, a] : [a, b];
  };

  const joins: CodeJoin[] = [];
  const inComposite = new Set<string>();
  for (const c of composites.values()) {
    // Orient the whole group by its majority; ties fall back to the first pair's orientation.
    const oriented = c.pairs.map(([a, b]) => orient(a, b));
    const targets = oriented.map(([, to]) => tableOfRef(to));
    const votes = (table: TableKey) => targets.filter((t) => t === table).length;
    const target = targets.reduce((best, t) => (votes(t) > votes(best) ? t : best), itemAt(targets, 0));
    const list = c.pairs.map(([a, b]): ColumnPair => (tableOfRef(b) === target ? [a, b] : [b, a]));
    const isColumn = (key: string | undefined, column: ColumnKey) => key !== undefined && cat.norm(key) === cat.norm(lastPart(column));
    const rank = ([, to]: ColumnPair) => (isColumn(singleKey.get(target), to) ? 0 : isColumn(firstKey.get(target), to) ? 1 : 2);
    const evidence = (p: ColumnPair) => need(pairs, pairId(p));
    list.sort((x, y) => rank(x) - rank(y) || evidence(y).alone.size - evidence(x).alone.size || evidence(x).order - evidence(y).order);
    for (const p of list) inComposite.add(pairId(p));
    joins.push({ from: list.map((p) => p[0]), to: list.map((p) => p[1]), source: "sql", statements: c.statements.size, sites: c.sites });
  }
  for (const [k, p] of pairs) {
    if (inComposite.has(k) && !p.alone.size) continue;
    const [from, to] = orient(p.a, p.b);
    joins.push({ from: [from], to: [to], source: "sql", statements: p.statements.size, sites: p.sites });
  }
  joins.push(...ormJoins.values());
  joins.sort((x, y) => x.from.join(",").localeCompare(y.from.join(",")) || x.to.join(",").localeCompare(y.to.join(",")) || x.source.localeCompare(y.source));

  // Discriminators: SQL literals only for the type column of a polymorphic pair (X_type beside X_id); ORM values as given.
  const discriminators: Record<ColumnKey, string[]> = {};
  const polymorphicType = (k: ColumnKey) => {
    const [table, name] = splitRef(k);
    const e = cat.table(table);
    if (!e || !/type$/i.test(name)) return false;
    const stem = name.replace(/_?type$/i, "").toLowerCase();
    return e.table.columns.some((c) => /id$/i.test(c.name) && c.name.replace(/_?id$/i, "").toLowerCase() === stem);
  };
  for (const [k, v] of literalValues) if (polymorphicType(k)) discriminators[k] = [...v].sort();
  for (const [k, v] of ormDiscriminators) discriminators[k] = [...new Set([...(discriminators[k] ?? []), ...v])].sort();

  const usageOut: Record<TableKey, number> = {};
  for (const e of [...cat.entries].sort((a, b) => a.key.localeCompare(b.key))) if (e.table.kind === "table") usageOut[e.key] = usage.get(e.key)?.size ?? 0;
  const mentions = findMentions(schema, walk.files.map((f) => ({ path: f.abs, text: f.text })));
  stats.ms = Math.round(performance.now() - t0);
  return { joins, discriminators: Object.fromEntries(Object.entries(discriminators).sort(([a], [b]) => a.localeCompare(b))), usage: usageOut, docs, files: walk.counts, skipped: walk.skipped, unmatched: models.unmatched, polymorphic: models.polymorphic, mentions, stats };
}
