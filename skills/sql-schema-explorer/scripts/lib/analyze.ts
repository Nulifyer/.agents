// Script proposals for sql-schema-explorer: table kinds, temporary-data patterns, areas, join guesses,
// polymorphic columns, map rows, and link-table descriptions. Pure and deterministic.
import { getOrAdd, itemAt, lastPart, need, splitRef, tableOfRef } from "./lookup.ts";
import { singular, squash, squashSingular, words } from "./names.ts";
import { typeFamily } from "./type-family.ts";
import type { Analysis, AnalyzeOptions, AreaKind, CodeEvidence, ColumnKey, Schema, SchemaTable, TableKey, Tier } from "./types";

type Join = Analysis["joins"][number];
/** Code joins as the scanner gives them, or as rebuilt from embedded payload evidence (tier and `with` already set). */
type CodeJoinIn = CodeEvidence["joins"][number] & { tier?: Exclude<Tier, "low">; with?: [string, string][] };
/** A column that code evidence names, resolved to the catalog. */
type CodeColumn = { key: TableKey; table: SchemaTable; column: string };
type CodeCandidate = { from: CodeColumn; to: CodeColumn; tier: Tier; with: [string, string][] };
const refOf = (c: CodeColumn): ColumnKey => `${c.key}.${c.column}`;
/** Copy or backup naming that, with zero code usage, suggests temporary data. */
const COPY_LIKE = (name: string) => /copy|backup/i.test(name) || /(^|_)(bak|old|prev|archive|keep)(_|$)/i.test(name) || /(^|_)\d{6,8}($|_)/.test(name) || /\d{4}[-_]\d{2}[-_]\d{2}/.test(name);

const AUDIT = /^(created|updated|modified|deleted|changed|inserted|last_?modified|last_?updated)_?by(_?id)?$|^checked_?out(_?by)?(_?id)?$|^owner(_?id)?$|^(assigned_?to|approved_?by)(_?id)?$|_by$/i;
const USERS = /^(users?|employees?|people|persons?|accounts?|members?)$/i;
const LOG_WORDS = new Set(["log", "logs", "tracking", "history", "audit", "event", "events"]);
const SEQUENCE = /^(sequence|seq|sort_?order|position|ordinal|display_?order)$/i;
const MEASURE = /^(?:count|total|sum|amount|number|quantity|size|length|position|level|rate|score|date|time|flag|value)$/;
const UNCOUNTABLE = new Set(["hardware", "software", "data", "information", "equipment", "staff", "media", "metadata", "feedback"]);

const stem = (name: string) => singular(words(name)[0] ?? name);
const withoutIdSuffix = (column: string) => column.replace(/(_id|_fk|Id|ID|_key)$/, "") || column;
const raise = (t: Tier): Tier => (t === "low" ? "medium" : "high");
const lower = (t: Tier): Tier => (t === "high" ? "medium" : "low");

export function analyze(schema: Schema, opts: AnalyzeOptions): Analysis {
  const ci = !schema.caseSensitive;
  const fold = (s: string) => (ci ? s.toLowerCase() : s);
  const keyOf = (t: SchemaTable): TableKey => (t.schema === schema.defaultSchema || !t.schema ? t.name : `${t.schema}.${t.name}`);
  const all = [...schema.tables].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  const byKey = new Map(all.map((t) => [keyOf(t), t]));
  const ignored = new Set([...opts.ignore].map(fold));
  const isIgnored = (k: TableKey) => ignored.has(fold(k));
  const colOf = (t: SchemaTable, name: string) => t.columns.find((c) => fold(c.name) === fold(name));

  // Effective single-column key: declared PK, else a column named id.
  const keyCol = new Map<TableKey, string | null>();
  for (const t of all) {
    const pk = t.primaryKey.length === 1 ? t.primaryKey[0] : null;
    keyCol.set(keyOf(t), pk ?? (t.primaryKey.length ? null : t.columns.find((c) => /^id$/i.test(c.name))?.name ?? null));
  }
  const targets = all.filter((t) => t.kind === "table" && !isIgnored(keyOf(t)));
  const fullKey = new Map<string, TableKey[]>(), lastKey = new Map<string, TableKey[]>(), keyNames = new Map<string, TableKey[]>();
  const push = (m: Map<string, TableKey[]>, k: string, v: TableKey) => { const a = getOrAdd(m, k, () => []); if (!a.includes(v)) a.push(v); };
  for (const t of targets) {
    const k = keyOf(t), kc = keyCol.get(k);
    push(fullKey, squashSingular(t.name), k);
    push(fullKey, squash(t.name), k);
    if (kc) push(lastKey, singular(words(t.name).at(-1) ?? t.name), k);
    if (kc && !/^id$/i.test(kc)) push(keyNames, kc.toLowerCase(), k);
  }
  /** Without an id suffix, a column that only shares its last word with a table is a value more often than a reference: `total_items`, `reply_count`, `is_member`. */
  const namesOneRow = (c: SchemaTable["columns"][number], word: string, to: TableKey[] | undefined) => !MEASURE.test(word) && !/^(?:bit|bool)/i.test(c.type) && singular(words(c.name).at(-1) ?? "") === (words(c.name).at(-1) ?? "").toLowerCase()
    && !!to?.some((k) => { const t = byKey.get(k), key = keyCol.get(k), type = t && key ? colOf(t, key)?.type : undefined; return !type || typeFamily(type) === typeFamily(c.type); });
  const userTable = targets.find((t) => USERS.test(t.name) && keyCol.get(keyOf(t)));

  // --- Joins ---
  const joins: Join[] = [];
  const polymorphic: Analysis["polymorphic"] = [];
  const handled = new Set<ColumnKey>();
  for (const t of all) {
    const k = keyOf(t);
    for (const fk of t.foreignKeys) fk.columns.forEach((c, i) => {
      const target = byKey.get(fk.table) ? fk.table : [...byKey.keys()].find((x) => fold(x) === fold(fk.table)) ?? fk.table;
      joins.push({ from: `${k}.${c}`, to: [`${target}.${fk.refColumns[i] ?? keyCol.get(target) ?? "id"}`], tier: "high", rule: "fk", evidence: ["fk"] });
      handled.add(fold(`${k}.${c}`));
    });
  }
  for (const t of all) {
    const k = keyOf(t), own = keyCol.get(k), ownStem = stem(t.name);
    const names = new Set(t.columns.map((c) => c.name.toLowerCase()));
    for (const c of t.columns) {
      const col = c.name, ck = `${k}.${col}`;
      if (handled.has(fold(ck)) || /^id$/i.test(col)) continue;
      const isOwnKey = !!own && fold(own) === fold(col);
      // Polymorphic pair: <p>_id/<p>Id with <p>_type/<p>Type in the same table.
      const p = col.match(/^(.+?)_?id$/i)?.[1]?.toLowerCase();
      if (p) {
        const by = t.columns.find((x) => x.name.toLowerCase() === `${p}_type` || x.name.toLowerCase() === `${p}type`);
        if (by) {
          const values = schema.discriminators[`${k}.${by.name}`] ?? schema.discriminators[ck];
          polymorphic.push(values ? { column: ck, by: by.name, values: [...values] } : { column: ck, by: by.name });
          continue;
        }
      }
      const typed = col.match(/^(.+?)_?type$/i)?.[1]?.toLowerCase();
      if (typed && (names.has(`${typed}_id`) || names.has(`${typed}id`))) continue;

      const stripped = withoutIdSuffix(col);
      const ks = squashSingular(stripped), kn = squash(stripped);
      const guess = (to: TableKey[] | undefined, rule: string, tier: Tier, keyName?: string): boolean => {
        const found = (to ?? []).filter((x) => x !== k);
        if (!found.length) return false;
        if (found.length > 2) return true;
        joins.push({ from: ck, to: found.map((x) => `${x}.${keyName ?? keyCol.get(x) ?? "id"}`), tier: found.length > 1 ? "low" : tier, rule, evidence: ["name"] });
        return true;
      };
      if (AUDIT.test(col)) { if (userTable && !isOwnKey) guess([keyOf(userTable)], "audit", "medium"); continue; }
      if (guess(fullKey.get(ks), "name", stripped !== col ? "high" : "medium")) continue;
      if (guess(fullKey.get(kn), "name", "medium")) continue;
      // A table's own key only references another table when its name says so (1:1 extension tables).
      if (isOwnKey) continue;
      if (guess(fullKey.get(ownStem + ks), "own-prefix", "medium")) continue;
      const last = singular(words(stripped).at(-1) ?? stripped);
      const byLastWord = lastKey.get(last);
      if (stripped !== col || namesOneRow(c, last, byLastWord)) { if (guess(byLastWord, "last-word", "low")) continue; }
      guess(keyNames.get(col.toLowerCase()), "same-key-name", "low", col);
    }
  }
  // Type family check, then module evidence.
  const typeOf = (ref: ColumnKey) => {
    const i = ref.lastIndexOf("."), t = byKey.get(ref.slice(0, i));
    return t ? colOf(t, ref.slice(i + 1))?.type : undefined;
  };
  const pairKey = (a: string, b: string) => [fold(a), fold(b)].sort().join("|");
  const modulePairs = new Set(schema.moduleJoins.map((m) => pairKey(m.from, m.to)));
  for (const j of joins) {
    const [to, ...more] = j.to;
    if (j.rule === "fk" || !to || more.length) continue;
    const a = typeOf(j.from), b = typeOf(to);
    if (a && b && typeFamily(a) !== typeFamily(b)) { j.tier = lower(j.tier); j.evidence.push("type-mismatch"); }
    if (modulePairs.has(pairKey(j.from, to))) { j.tier = raise(j.tier); j.evidence.push("module"); }
  }
  const guessedCols = new Set(joins.map((j) => fold(j.from)));
  const polyCols = new Set(polymorphic.map((p) => fold(p.column)));
  const isKeyRef = (ref: string) => {
    const i = ref.lastIndexOf("."), t = byKey.get(ref.slice(0, i)) ?? [...byKey.values()].find((x) => fold(keyOf(x)) === fold(ref.slice(0, i)));
    const kc = t && keyCol.get(keyOf(t));
    return !!(t && kc && fold(kc) === fold(ref.slice(i + 1)) && t.kind === "table" && !isIgnored(keyOf(t)));
  };
  const seenModule = new Set<string>();
  for (const m of schema.moduleJoins) {
    const [src, dst] = isKeyRef(m.to) && !isKeyRef(m.from) ? [m.from, m.to] : isKeyRef(m.from) && !isKeyRef(m.to) ? [m.to, m.from] : [null, null];
    if (!src || !dst || guessedCols.has(fold(src)) || polyCols.has(fold(src)) || seenModule.has(fold(src))) continue;
    const i = src.lastIndexOf("."), t = byKey.get(src.slice(0, i));
    if (!t || !colOf(t, src.slice(i + 1)) || fold(src.slice(0, i)) === fold(dst.slice(0, dst.lastIndexOf(".")))) continue;
    const j: Join = { from: src, to: [dst], tier: "low", rule: "module", evidence: ["module"] };
    const a = typeOf(src), b = typeOf(dst);
    if (a && b && typeFamily(a) !== typeFamily(b)) j.evidence.push("type-mismatch");
    joins.push(j);
    seenModule.add(fold(src));
  }
  if (opts.code) applyCodeEvidence(opts.code);
  joins.sort((a, b) => a.from.localeCompare(b.from));
  polymorphic.sort((a, b) => a.column.localeCompare(b.column));

  /**
   * Code evidence (SQL text and ORM models) outranks name and module guesses for its column; declared FKs still win.
   * Tiers: given tier (embedded evidence, never re-tiered) > ORM high > SQL self-join low > >= 2 statements high >
   * target key covered high > name-consistent medium > low. Low pairs that are companions of an accepted composite are dropped.
   */
  function applyCodeEvidence(code: CodeEvidence) {
    const tableNamed = (name: string) => byKey.get(name) ?? all.find((t) => fold(keyOf(t)) === fold(name));
    const canon = (ref: string): CodeColumn | null => {
      const [t, c] = splitRef(ref), table = tableNamed(t), col = table && colOf(table, c);
      return table && col ? { key: keyOf(table), table, column: col.name } : null;
    };
    const keyCovered = (to: CodeColumn, companions: string[]) => {
      const kc = keyCol.get(to.key);
      if (kc && fold(kc) === fold(to.column)) return true;
      const cols = new Set([to.column, ...companions].map(fold));
      return [to.table.primaryKey, ...to.table.unique].some((key) => key.length > 0 && key.every((c) => cols.has(fold(c))));
    };
    const bare = (s: string) => squash(withoutIdSuffix(s));
    const nameConsistent = (from: CodeColumn, to: CodeColumn) => bare(from.column) === bare(to.column)
      || squashSingular(withoutIdSuffix(from.column)) === squashSingular(to.table.name)
      || singular(words(from.column).at(-1) ?? from.column) === singular(words(to.table.name).at(-1) ?? to.table.name);
    const cands: CodeCandidate[] = [];
    for (const raw of code.joins as CodeJoinIn[]) {
      const [main, ...others] = raw.from.map((f, i) => { const t = raw.to[i]; return { from: canon(f), to: t ? canon(t) : null }; });
      const from = main?.from, to = main?.to;
      if (!from || !to) continue;
      const companions = raw.with
        ? raw.with.flatMap(([f, t]): [string, string][] => { const a = colOf(from.table, f), b = colOf(to.table, t); return a && b ? [[a.name, b.name]] : []; })
        : others.flatMap((p): [string, string][] => (p.from?.key === from.key && p.to?.key === to.key ? [[p.from.column, p.to.column]] : []));
      const tier: Tier = raw.tier ?? (raw.source === "orm" ? "high"
        : fold(from.key) === fold(to.key) ? "low"
        : raw.statements >= 2 ? "high"
        : keyCovered(to, companions.map(([, t]) => t)) ? "high"
        : nameConsistent(from, to) ? "medium" : "low");
      cands.push({ from, to, tier, with: companions });
    }
    const pairId = (from: TableKey, f: string, to: TableKey, t: string) => fold(`${from}.${f}>${to}.${t}`);
    const companionPairs = new Set(cands.filter((c) => c.tier !== "low").flatMap((c) => c.with.map(([f, t]) => pairId(c.from.key, f, c.to.key, t))));
    const byCol = new Map<string, CodeCandidate[]>();
    for (const c of cands) {
      // A pair that repeats a companion of an accepted composite is not a join on its own (e.g. Region = Region).
      if (c.tier !== "high" && !c.with.length && companionPairs.has(pairId(c.from.key, c.from.column, c.to.key, c.to.column))) continue;
      const k = fold(refOf(c.from));
      if (handled.has(k)) continue; // declared FK wins
      getOrAdd(byCol, k, () => []).push(c);
    }
    const rank = { high: 3, medium: 2, low: 1 } as const;
    for (const [k, list] of byCol) {
      const byTarget = new Map<string, CodeCandidate>();
      for (const c of list) {
        const t = fold(refOf(c.to)), prev = byTarget.get(t);
        if (!prev || rank[c.tier] > rank[prev.tier] || (rank[c.tier] === rank[prev.tier] && c.with.length > prev.with.length)) byTarget.set(t, c);
      }
      const chosen = [...byTarget.values()].sort((a, b) => rank[b.tier] - rank[a.tier] || refOf(a.to).localeCompare(refOf(b.to)));
      const [best] = chosen;
      if (!best) continue;
      const from = refOf(best.from);
      const evidence: Join["evidence"] = ["code"];
      // The code join replaces the guesses for its column and keeps their evidence when they agree on a target.
      for (const j of joins.filter((x) => fold(x.from) === k)) {
        const agrees = j.to.some((t) => byTarget.has(fold(t)));
        for (const e of j.evidence) if ((e === "name" || e === "module") && agrees && !evidence.includes(e)) evidence.push(e);
        joins.splice(joins.indexOf(j), 1);
      }
      const join: Join = { from, to: chosen.map((c) => refOf(c.to)), tier: best.tier, rule: "code", evidence };
      if (chosen.length === 1 && best.with.length) join.with = best.with;
      joins.push(join);
      // Several code targets with a code discriminator in the same table: a polymorphic column without a name pair.
      if (chosen.length > 1 && !polymorphic.some((p) => fold(p.column) === k)) {
        const disc = Object.entries(code.discriminators).find(([d]) => fold(tableOfRef(d)) === fold(best.from.key));
        if (disc) polymorphic.push({ column: from, by: lastPart(disc[0]), values: [...disc[1]] });
      }
    }
    // Discriminator values from code join the polymorphic entries.
    const valuesOf = (column: ColumnKey) => Object.entries(code.discriminators).find(([d]) => fold(d) === fold(column))?.[1];
    for (const p of polymorphic) {
      if (!p.by) continue;
      const values = valuesOf(`${tableOfRef(p.column)}.${p.by}`) ?? valuesOf(p.column);
      if (values) p.values = [...new Set([...(p.values ?? []), ...values])];
    }
  }

  // --- Graph for kinds, areas, map: declared FKs and high/medium single-target guesses between analysed tables ---
  const core = all.filter((t) => t.kind === "table" && !isIgnored(keyOf(t)));
  const coreKeys = new Set(core.map(keyOf));
  const tableOf = (ref: string) => {
    const name = ref.slice(0, ref.lastIndexOf("."));
    return coreKeys.has(name) ? name : [...coreKeys].find((x) => fold(x) === fold(name));
  };
  type Edge = { from: TableKey; col: string; to: TableKey };
  const edges: Edge[] = [];
  for (const j of joins) {
    const [target, ...more] = j.to;
    if (j.tier === "low" || !target || more.length) continue;
    const from = tableOf(j.from), to = tableOf(target);
    if (from && to && from !== to) edges.push({ from, col: j.from.slice(j.from.lastIndexOf(".") + 1), to });
  }
  const out = new Map<TableKey, Set<TableKey>>(), inn = new Map<TableKey, Set<TableKey>>();
  const adj = new Map<TableKey, Map<TableKey, number>>();
  const add = (m: Map<TableKey, Set<TableKey>>, a: TableKey, b: TableKey) => getOrAdd(m, a, () => new Set()).add(b);
  const weigh = (a: TableKey, b: TableKey) => { const m = getOrAdd(adj, a, () => new Map()); m.set(b, (m.get(b) ?? 0) + 1); };
  for (const e of edges) {
    add(out, e.from, e.to); add(inn, e.to, e.from);
    if (AUDIT.test(e.col)) continue;
    weigh(e.from, e.to);
    weigh(e.to, e.from);
  }
  const kinds: Record<TableKey, AreaKind> = {};
  for (const t of core) {
    const k = keyOf(t);
    const refCols = new Set(edges.filter((e) => e.from === k).map((e) => fold(e.col)));
    const other = t.columns.filter((c) => !refCols.has(fold(c.name)));
    if (refCols.size >= 2 && other.length <= 2 && !keyCol.get(k)) kinds[k] = "junction";
    else if (t.columns.length <= 3 && !(out.get(k)?.size) && (inn.get(k)?.size ?? 0) >= 1) kinds[k] = "lookup";
    else kinds[k] = "entity";
  }

  // --- Areas ---
  const area = new Map<TableKey, string>(), rule = new Map<TableKey, string>();
  const assign = (k: TableKey, a: string, r: string) => { area.set(k, a); rule.set(k, r); };
  const logTables = core.filter((t) => { const w = words(t.name).map((x) => x.toLowerCase()); const last = w.at(-1) === "meta" ? w.at(-2) : w.at(-1); return !!last && LOG_WORDS.has(last); });
  if (logTables.length >= 2) for (const t of logTables) assign(keyOf(t), "Activity", "log-name");
  const inDegree = (k: TableKey) => inn.get(k)?.size ?? 0;
  const byInDegree = (a: TableKey, b: TableKey) => inDegree(b) - inDegree(a) || a.localeCompare(b);
  const families = new Map<string, TableKey[]>();
  for (const t of core) if (!area.has(keyOf(t))) getOrAdd(families, stem(t.name), () => []).push(keyOf(t));
  for (const [s, members] of families) {
    const [head] = [...members].sort(byInDegree);
    if (!head || members.length < 3 || !members.some((m) => kinds[m] === "entity")) continue;
    const headName = need(byKey, head).name;
    const name = squashSingular(headName) === s ? headName : words(headName)[0] ?? headName;
    for (const m of members) assign(m, name, "prefix");
  }
  for (const t of core) {
    const k = keyOf(t);
    if (!area.has(k) && kinds[k] === "entity" && (adj.get(k)?.size ?? 0) >= 5) assign(k, t.name, "hub");
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of core) {
      const k = keyOf(t);
      if (area.has(k) || kinds[k] === "lookup") continue;
      const votes = new Map<string, number>();
      for (const [nb, w] of adj.get(k) ?? []) { const a = area.get(nb); if (a && kinds[nb] !== "lookup") votes.set(a, (votes.get(a) ?? 0) + w); }
      const [best, second] = [...votes].sort((a, b) => b[1] - a[1]);
      if (best) { assign(k, best[0], best[1] === second?.[1] ? "graph-tie" : "graph"); changed = true; }
    }
  }
  // Remaining lookups, junctions, and entities without strong neighbours: settle tables whose neighbours are all placed first;
  // when stuck, place the junction (then the table) with the largest share of placed neighbours.
  const allNbrs = (k: TableKey) => [...new Set([...(inn.get(k) ?? []), ...(out.get(k) ?? [])])];
  const settle = (k: TableKey) => {
    if (kinds[k] === "entity") {
      const votes = new Map<string, number>();
      for (const e of edges) {
        const a = e.from === k ? area.get(e.to) : e.to === k ? area.get(e.from) : undefined;
        if (a) votes.set(a, (votes.get(a) ?? 0) + 1);
      }
      const [best] = [...votes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      if (best) assign(k, best[0], "weak-graph");
      return;
    }
    const [user, ...others] = new Set(allNbrs(k).flatMap((n) => area.get(n) ?? []));
    if (others.length) assign(k, "Shared", "lookup-multi");
    else if (user) assign(k, user, "lookup-single");
  };
  for (let guard = 0; guard < core.length + 1; guard++) {
    const open = core.map(keyOf).filter((k) => !area.has(k) && allNbrs(k).length);
    if (!open.length) break;
    const ready = open.filter((k) => allNbrs(k).every((n) => area.has(n)));
    if (ready.length) { for (const k of ready) settle(k); if (ready.some((k) => area.has(k))) continue; }
    const share = (k: TableKey) => allNbrs(k).filter((n) => area.has(n)).length / allNbrs(k).length;
    const next = open.filter((k) => share(k) > 0).sort((a, b) => Number(kinds[b] === "junction") - Number(kinds[a] === "junction") || share(b) - share(a) || a.localeCompare(b))[0];
    if (!next) break;
    settle(next);
  }
  for (const t of core) if (!area.has(keyOf(t))) assign(keyOf(t), "Other", "isolated");
  const tierOf = (r: string): Tier => (/^(prefix|hub|lookup-single)$/.test(r) ? "high" : /^(graph|lookup-multi|log-name)$/.test(r) ? "medium" : "low");
  const kindRank: Record<AreaKind, number> = { entity: 0, junction: 1, lookup: 2 };
  const groups = new Map<string, TableKey[]>();
  for (const t of core) getOrAdd(groups, need(area, keyOf(t)), () => []).push(keyOf(t));
  const kindOrder = (k: TableKey) => kindRank[kinds[k] ?? "entity"];
  const areas = [...groups].map(([name, ks]) => {
    const [head] = [...ks].sort(byInDegree);
    ks.sort((a, b) => (a === head ? -1 : b === head ? 1 : 0) || kindOrder(a) - kindOrder(b) || a.localeCompare(b));
    return { name, tables: ks.map((k) => { const r = need(rule, k); return { name: k, tier: tierOf(r), rule: r }; }) };
  }).sort((a, b) => Number(a.name === "Other") - Number(b.name === "Other") || Number(a.name === "Shared") - Number(b.name === "Shared") || b.tables.length - a.tables.length || a.name.localeCompare(b.name));

  /** Name-token proposals, plus tables the code never uses whose name also looks like a copy or backup. */
  function temporaryProposals(): Analysis["temporary"] {
    const byName = proposeTemporary(all.map((t) => [keyOf(t), t.name] as const));
    if (!opts.code) return byName;
    const proposed = new Set(byName.flatMap((p) => p.tables.map(fold)));
    const usage = new Map(Object.entries(opts.code.usage).map(([k, n]) => [fold(k), n]));
    const unused = all.filter((t) => !proposed.has(fold(keyOf(t))) && (usage.get(fold(keyOf(t))) ?? 0) === 0 && COPY_LIKE(t.name))
      .map((t) => ({ pattern: keyOf(t), tables: [keyOf(t)], reason: "unused" as const }));
    return [...byName, ...unused].sort((a, b) => a.pattern.localeCompare(b.pattern));
  }

  return {
    kinds,
    temporary: temporaryProposals(),
    areas,
    joins,
    polymorphic,
    mapRows: proposeMapRows(core.map(keyOf), edges, kinds, keyCol, inn),
    linkDescriptions: describeLinks(core, keyOf, kinds, edges),
  };
}

/** Temporary-data patterns by name token (U4). Each table goes to the first pattern that matches it. */
export function proposeTemporary(tables: readonly (readonly [TableKey, string])[]): Analysis["temporary"] {
  const rules: [string, (name: string, w: string[]) => boolean][] = [
    ["zz_*", (n) => /^zz_/i.test(n)],
    ["z_*", (n) => /^z_/i.test(n)],
    ["tmp_*", (n) => /^tmp_/i.test(n)],
    ["temp_*", (n) => /^temp_/i.test(n)],
    ["Import_*", (n) => /^import_/i.test(n)],
    ["_*", (n) => /^_/.test(n)],
    ["*_bak", (n) => /_bak$/i.test(n)],
  ];
  const found = new Map<string, TableKey[]>();
  for (const [key, name] of tables) {
    const w = words(name).map((x) => x.toLowerCase());
    let pattern = rules.find(([, test]) => test(name, w))?.[0];
    if (!pattern && (w.includes("old") || w.includes("legacy"))) pattern = name;
    if (!pattern) { const v = name.match(/_(v\d+)$/i); if (v) pattern = `*_${v[1]}`; }
    if (pattern) getOrAdd(found, pattern, () => []).push(key);
  }
  return [...found].map(([pattern, ts]) => ({ pattern, tables: ts.sort(), reason: "name" as const })).sort((a, b) => a.pattern.localeCompare(b.pattern));
}

function proposeMapRows(keys: TableKey[], edges: { from: TableKey; col: string; to: TableKey }[], kinds: Record<TableKey, AreaKind>,
  keyCol: Map<TableKey, string | null>, inn: Map<TableKey, Set<TableKey>>): TableKey[][] {
  const core = edges.filter((e) => !AUDIT.test(e.col) && kinds[e.from] !== "lookup" && kinds[e.to] !== "lookup");
  const deg = new Map<TableKey, { others: Set<TableKey>; edges: number }>();
  const count = (n: TableKey, other: TableKey) => { const d = getOrAdd(deg, n, () => ({ others: new Set(), edges: 0 })); d.others.add(other); d.edges++; };
  for (const e of core) { count(e.from, e.to); count(e.to, e.from); }
  const picked = [...deg].filter(([n]) => keyCol.get(n) && kinds[n] === "entity")
    .sort(([a, x], [b, y]) => y.others.size - x.others.size || y.edges - x.edges || a.localeCompare(b)).slice(0, 7).map(([n]) => n);
  const pick = new Set(picked);
  const [first] = picked;
  if (!first) return [];
  // Row 1: longest path alternating entity - bridge - entity. Among equally long paths, prefer a containment chain:
  // entities whose in-degree rises (or falls) monotonically along the path; then the lexically first path.
  const link = new Map<TableKey, { via: TableKey; to: TableKey }[]>();
  for (const via of keys) {
    if (keyCol.get(via)) continue;
    const [a, b, ...more] = new Set(core.filter((e) => e.from === via).map((e) => e.to));
    if (!a || !b || more.length || !pick.has(a) || !pick.has(b)) continue;
    getOrAdd(link, a, () => []).push({ via, to: b });
    getOrAdd(link, b, () => []).push({ via, to: a });
  }
  const degIn = (t: TableKey) => inn.get(t)?.size ?? 0;
  const monotonic = (path: TableKey[]) => {
    const degrees = path.filter((_, i) => i % 2 === 0).map(degIn);
    const steps = degrees.slice(1).map((d, i) => d - itemAt(degrees, i));
    return Math.max(steps.filter((s) => s > 0).length, steps.filter((s) => s < 0).length);
  };
  const canonical = (path: TableKey[]) => { const r = [...path].reverse(); return path.join("\u0000") <= r.join("\u0000") ? path : r; };
  let best: TableKey[] = [first];
  const consider = (path: TableKey[]) => {
    const p = canonical(path), b = canonical(best);
    if (p.length > b.length || (p.length === b.length && (monotonic(p) > monotonic(b) || (monotonic(p) === monotonic(b) && p.join("\u0000") < b.join("\u0000"))))) best = [...p];
  };
  const walk = (path: TableKey[], end: TableKey) => {
    consider(path);
    for (const l of link.get(end) ?? []) if (!path.includes(l.to) && path.length + 2 <= 6) walk([...path, l.via, l.to], l.to);
  };
  for (const p of picked) walk([p], p);
  if (degIn(itemAt(best, 0)) > degIn(itemAt(best, best.length - 1))) best.reverse();
  const rows: TableKey[][] = [best];
  const placed = new Set(best);
  const x = (n: TableKey) => best.indexOf(n);
  const rest = picked.filter((n) => !placed.has(n)).map((n) => {
    const nb = core.filter((e) => e.from === n || e.to === n).map((e) => (e.from === n ? e.to : e.from)).filter((m) => placed.has(m));
    return { n, bary: nb.length ? nb.reduce((s, m) => s + x(m), 0) / nb.length : best.length };
  }).sort((a, b) => a.bary - b.bary || a.n.localeCompare(b.n)).map((r) => r.n);
  for (let i = 0; i < rest.length && rows.length < 3; i += 6) rows.push(rest.slice(i, i + 6));
  return rows;
}

function describeLinks(core: SchemaTable[], keyOf: (t: SchemaTable) => TableKey, kinds: Record<TableKey, AreaKind>,
  edges: { from: TableKey; col: string; to: TableKey }[]): Record<TableKey, string> {
  const phrase = (k: TableKey) => {
    const w = words(k.slice(k.lastIndexOf(".") + 1)).map((x) => x.toLowerCase());
    const last = w.pop();
    if (last === undefined) return k;
    const plural = last.endsWith("s") || UNCOUNTABLE.has(last) ? last : last.endsWith("y") && !/[aeiou]y$/.test(last) ? `${last.slice(0, -1)}ies` : `${last}s`;
    return [...w, plural].join(" ");
  };
  const out: Record<TableKey, string> = {};
  for (const t of core) {
    const k = keyOf(t);
    if (kinds[k] !== "junction") continue;
    const colIndex = (c: string) => t.columns.findIndex((x) => x.name === c);
    const refs = edges.filter((e) => e.from === k).sort((a, b) => colIndex(a.col) - colIndex(b.col));
    const own = squash(t.name);
    const prefix = (x: TableKey) => { const s = squashSingular(x.slice(x.lastIndexOf(".") + 1)); return own.startsWith(s) ? s.length : 0; };
    const targets = [...new Set(refs.map((e) => e.to))].sort((a, b) => prefix(b) - prefix(a));
    const [left, right, ...more] = targets;
    if (!left || !right || more.length) continue;
    const owner = refs.some((e) => e.to === right && /owner/i.test(e.col));
    const ordered = t.columns.some((c) => SEQUENCE.test(c.name));
    out[k] = `Links ${phrase(left)} to ${owner ? "their owners" : phrase(right)}${ordered ? ", in order" : ""}.`;
  }
  return out;
}
