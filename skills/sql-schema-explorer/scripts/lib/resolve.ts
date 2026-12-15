// Overlay + schema + analysis (+ accepted code evidence) -> payload.
// Ref precedence: fk > joins key > non-null joinRules > code > (null joinRules reject the rest) > module/name guesses.
import { getOrAdd, itemAt, splitRef, tableOfRef } from "./lookup.ts";
import { typeFamily } from "./type-family.ts";
import type { Analysis, ColumnKey, LayoutModule, Overlay, Payload, PayloadTable, Provenance, Ref, Schema, TableKey } from "./types.ts";
import { Catalog, type Check, type Entry, joinRuleWarnings, pageOverlay, ruleMatch, TEMPORARY_AREA, VIEWS_AREA } from "./overlay.ts";
import { codeFingerprint, fingerprint } from "./fingerprint.ts";
import { tableKey } from "./normalize.ts";

export type CodeJoinsEvidence = NonNullable<Payload["evidence"]>;

/** Fingerprints of the full inputs; passed in when the inputs come from a page, which stores excluded tables by name only. */
export interface Identity { schema?: string; code?: string }

/**
 * The schema as embedded in the page: no column defaults, and excluded tables as a name without columns,
 * so the overlay's `exclude` entries still resolve when a build starts from the page.
 */
export function pageSnapshot(schema: Schema, isExcluded: (column: ColumnKey) => boolean, excluded: (t: Schema["tables"][number]) => boolean): Schema {
  return {
    ...schema,
    tables: schema.tables.map((t) => excluded(t)
      ? { schema: t.schema, name: t.name, kind: t.kind, primaryKey: [], unique: [], columns: [], foreignKeys: [] }
      : { ...t, columns: t.columns.map(({ default: _default, ...c }) => c) }),
    moduleJoins: schema.moduleJoins.filter((j) => !isExcluded(j.from) && !isExcluded(j.to)),
    discriminators: Object.fromEntries(Object.entries(schema.discriminators).filter(([c]) => !isExcluded(c))),
  };
}

export interface Resolved {
  payload: Payload;
  warnings: string[];
  rejected: ColumnKey[];
  /** Undecided guesses not drawn: low tier, ambiguous, or polymorphic. */
  pending: { column: ColumnKey; reason: "low" | "ambiguous" | "polymorphic"; to: ColumnKey[]; rule: string; by?: string | null; values?: string[] }[];
  /** Inferred refs with their analysis rule, for review grouping. */
  inferred: { column: ColumnKey; to: ColumnKey; rule: string; tier: string }[];
  /** Code refs overridden by an overlay `joins` key or a non-null joinRule. */
  conflicts: { column: ColumnKey; code: ColumnKey[]; overlay: ColumnKey[] | null; by: "joins" | "joinRules" }[];
}

const tierRank = { high: 3, medium: 2, low: 1 } as const;

/** Accepted code joins (tier high/medium) from an analysis that ran with code evidence, in a stable order. */
export function acceptedCodeJoins(analysis: Analysis): CodeJoinsEvidence["codeJoins"] {
  return analysis.joins
    .filter((j) => j.evidence.includes("code") && j.tier !== "low")
    .map((j) => ({ from: [j.from], to: [...j.to], ...(j.with?.length ? { with: j.with.map(([a, b]) => [a, b] as [string, string]) } : {}), tier: j.tier as "high" | "medium" }))
    .sort((a, b) => a.from.join(",").localeCompare(b.from.join(",")) || a.to.join(",").localeCompare(b.to.join(",")) || a.tier.localeCompare(b.tier));
}

export function resolve(
  schema: Schema,
  overlay: Overlay,
  analysis: Analysis,
  generated: Provenance,
  check: Check,
  deps: Pick<LayoutModule, "layoutMap">,
  code: CodeJoinsEvidence | null = null,
  identity: Identity = {},
): Resolved {
  const cat = new Catalog(schema);
  const m = check.membership;
  const codeBy = new Map<string, CodeJoinsEvidence["codeJoins"]>();
  for (const j of code?.codeJoins ?? []) {
    const [main] = j.from;
    const column = main && cat.canonColumn(main);
    if (column) getOrAdd(codeBy, cat.norm(column), () => []).push(j);
  }
  const warnings: string[] = joinRuleWarnings(cat, overlay, analysis, new Set(codeBy.keys()));
  // Sidebar order: a model area keeps its first-listed table (the area's main table) on top, the rest alphabetical; auto areas are alphabetical.
  const lower = (s: string) => s.toLowerCase();
  const byName = (a: string, b: string) => (lower(a) < lower(b) ? -1 : lower(a) > lower(b) ? 1 : a < b ? -1 : a > b ? 1 : 0);
  const sorted = (tables: TableKey[], keepFirst: boolean) => { const kept = keepFirst ? 1 : 0; return [...tables.slice(0, kept), ...tables.slice(kept).sort(byName)]; };
  const areas: Payload["areas"] = m.areas.filter((a) => a.tables.length).map((a) => ({ name: a.name, tables: sorted(a.tables, true) }));
  if (m.views.length) areas.push({ name: VIEWS_AREA, tables: sorted(m.views, false), auto: "views" });
  if (m.temporaryTables.length) areas.push({ name: TEMPORARY_AREA, tables: sorted(m.temporaryTables, false), auto: "temporary" });
  const included = new Set(areas.flatMap((a) => a.tables));
  const columnOf = (ref: ColumnKey) => cat.column(ref);
  const includedRef = (ref: ColumnKey) => { const hit = columnOf(ref); return hit && included.has(hit.entry.key) ? `${hit.entry.key}.${hit.column}` : undefined; };

  const tables: PayloadTable[] = [];
  for (const area of areas) for (const key of area.tables) {
    const e = cat.known(key);
    const t: PayloadTable = {
      name: key,
      area: area.name,
      kind: e.table.kind,
      description: overlay.tables?.[key] ?? e.table.comment ?? "",
      pk: [...e.table.primaryKey],
      columns: e.table.columns.map((c) => [c.name, c.type, c.nullable ? 1 : 0, overlay.notes?.[`${key}.${c.name}`] ?? c.comment ?? ""]),
    };
    if (area.auto === "temporary") t.temporary = true;
    tables.push(t);
    if (!t.description && area.auto === undefined && analysis.kinds[key] === "entity") warnings.push(`entity table ${key} has no description`);
  }

  const polymorphic = new Map(analysis.polymorphic.map((p) => [cat.norm(p.column), p]));
  const guesses = new Map<string, Analysis["joins"][number]>();
  for (const j of analysis.joins) {
    if (j.evidence.includes("code")) continue; // code evidence arrives through `code`, never as a guess
    const k = cat.norm(j.from);
    const prev = guesses.get(k);
    if (!prev || tierRank[j.tier] > tierRank[prev.tier]) guesses.set(k, j);
  }
  const joins = overlay.joins ?? {};
  const joinKeys = new Map(Object.keys(joins).map((k) => [cat.norm(k), k]));
  const refs: Ref[] = [];
  const rejected: ColumnKey[] = [];
  const pending: Resolved["pending"] = [];
  const inferred: Resolved["inferred"] = [];
  const conflicts: Resolved["conflicts"] = [];
  const familyMismatch = (from: ColumnKey, to: ColumnKey) => {
    const ta = cat.columnType(from), tb = cat.columnType(to);
    if (ta === undefined || tb === undefined) return;
    if (typeFamily(ta) !== typeFamily(tb)) warnings.push(`join ${from} -> ${to}: type ${ta} does not match ${tb}`);
  };
  const codeTargets = (k: string) => [...new Set((codeBy.get(k) ?? []).flatMap((j) => j.to.map((t) => includedRef(t)).filter((x): x is string => !!x)))].sort();
  const sameTargets = (a: ColumnKey[], b: ColumnKey[]) => a.length === b.length && a.every((x) => b.some((y) => cat.norm(x) === cat.norm(y)));

  /** Catalog spelling of the [from, to] column pairs of a composite join. */
  const companions = (from: Entry, target: ColumnKey, pairs: [string, string][]) => {
    const to = cat.known(tableOfRef(target));
    return pairs.map(([f, t]): [string, string] => [cat.columnName(from, f), cat.columnName(to, t)]);
  };

  for (const t of tables) {
    const e = cat.known(t.name);
    for (const c of e.table.columns) {
      const key = `${t.name}.${c.name}`;
      const nk = cat.norm(key);
      const overlayKey = joinKeys.get(nk);
      const fkMain = e.table.foreignKeys.filter(({ columns: [first] }) => first !== undefined && cat.norm(first) === cat.norm(c.name));
      const fkCompanion = e.table.foreignKeys.some((fk) => fk.columns.slice(1).some((x) => cat.norm(x) === cat.norm(c.name)));
      if (fkMain.length || fkCompanion) {
        if (fkMain.length) {
          const to: [TableKey, string][] = [];
          let withPairs: [string, string][] | undefined;
          for (const fk of fkMain) {
            const target = cat.table(fk.table);
            if (!target || !included.has(target.key)) continue;
            const [main, ...others] = fk.columns.map((col, i): [string, string] => [cat.columnName(e, col), cat.columnName(target, itemAt(fk.refColumns, i))]);
            if (!main) continue;
            to.push([target.key, main[1]]);
            if (others.length && fkMain.length === 1) withPairs = others;
          }
          if (to.length) refs.push({ from: [t.name, c.name], to, kind: "fk", ...(withPairs ? { with: withPairs } : {}) });
          if (overlayKey !== undefined) {
            const spec = joins[overlayKey];
            if (!spec || !sameTargets(spec.to, to.map(([tt, cc]) => `${tt}.${cc}`))) warnings.push(`joins.${overlayKey} contradicts the declared foreign key on ${key}; the foreign key is shown`);
          }
        }
        continue;
      }
      const coded = codeTargets(nk);
      if (overlayKey !== undefined) {
        const spec = joins[overlayKey];
        if (!spec) {
          rejected.push(key);
          if (coded.length) conflicts.push({ column: key, code: coded, overlay: null, by: "joins" });
          continue;
        }
        const to = spec.to.map(includedRef).filter((x): x is string => !!x);
        if (coded.length && !sameTargets(coded, spec.to.map((x) => cat.canonColumn(x) ?? x))) conflicts.push({ column: key, code: coded, overlay: spec.to.map((x) => cat.canonColumn(x) ?? x), by: "joins" });
        const [main] = to;
        if (!main) continue;
        const ref: Ref = { from: [t.name, c.name], to: to.map(splitRef), kind: "confirmed" };
        if (spec.to.length > 1 || spec.by !== undefined) ref.poly = true;
        if (spec.by !== undefined) ref.by = cat.columnName(e, spec.by);
        if (spec.when !== undefined) {
          const when: Record<string, string> = {};
          if (typeof spec.when === "string") when[main] = spec.when;
          else for (const [target, value] of Object.entries(spec.when)) { const canon = includedRef(target); if (canon) when[canon] = value; }
          ref.when = when;
        }
        if (spec.with && to.length === 1) {
          ref.with = companions(e, main, Object.entries(spec.with));
        } else if (!spec.with && to.length === 1 && sameTargets(coded, to)) {
          // The overlay confirms the target the code joins on; the code's composite companions still apply.
          const pairs = (codeBy.get(nk) ?? []).find((j) => j.with?.length)?.with;
          if (pairs) ref.with = companions(e, main, pairs);
        }
        refs.push(ref);
        for (const target of to) familyMismatch(key, target);
        continue;
      }
      const rule = (overlay.joinRules ?? []).find((r) => ruleMatch(r.match, key, schema.caseSensitive));
      if (rule && rule.to !== null) {
        const target = includedRef(rule.to);
        if (coded.length && !(target && sameTargets(coded, [target]))) conflicts.push({ column: key, code: coded, overlay: [cat.canonColumn(rule.to) ?? rule.to], by: "joinRules" });
        if (target && cat.norm(target) !== nk) {
          refs.push({ from: [t.name, c.name], to: [splitRef(target)], kind: "confirmed" });
          familyMismatch(key, target);
        }
        continue;
      }
      const [codedMain] = coded;
      if (codedMain) {
        const ref: Ref = { from: [t.name, c.name], to: coded.map(splitRef), kind: "code" };
        if (coded.length > 1) {
          ref.poly = true;
          const by = polymorphic.get(nk)?.by;
          if (by) ref.by = cat.columnName(e, by);
        } else {
          const [best] = (codeBy.get(nk) ?? []).filter((j) => j.to.some((x) => includedRef(x) === codedMain))
            .sort((a, b) => tierRank[b.tier] - tierRank[a.tier] || (b.with?.length ?? 0) - (a.with?.length ?? 0));
          if (best?.with?.length) ref.with = companions(e, codedMain, best.with);
        }
        refs.push(ref);
        continue;
      }
      if (rule) { if (e.table.kind === "table" && guesses.has(nk)) rejected.push(key); continue; }
      const poly = polymorphic.get(nk);
      // Script guesses apply to tables only; view columns get refs only from the overlay or code.
      if (e.table.kind === "view") continue;
      if (poly) { pending.push({ column: key, reason: "polymorphic", to: [], rule: "polymorphic", by: poly.by, values: poly.values }); continue; }
      const guess = guesses.get(nk);
      if (!guess) continue;
      const to = guess.to.map(includedRef).filter((x): x is string => !!x);
      const [main] = to;
      if (!main) continue;
      if (guess.tier === "low" || to.length > 1) { pending.push({ column: key, reason: to.length > 1 ? "ambiguous" : "low", to, rule: guess.rule }); continue; }
      refs.push({ from: [t.name, c.name], to: [splitRef(main)], kind: "inferred" });
      inferred.push({ column: key, to: main, rule: guess.rule, tier: guess.tier });
      if (guess.tier === "medium") {
        const note = overlay.notes?.[key] ?? c.comment ?? "";
        const named = [...note.matchAll(/\b([A-Za-z_][\w]*)\.([A-Za-z_]\w*)\b/g)].map(([, table = ""]) => cat.canonTable(table)).filter(Boolean);
        const target = tableOfRef(main);
        if ((named.length && !named.includes(target)) || /\bno (?:relationship|lookup|reference|join)\b/i.test(note)) warnings.push(`inferred join ${key} -> ${main} conflicts with its note "${note}"; confirm or reject it`);
      }
    }
  }

  const rows = (overlay.map?.rows ?? []).map((row) => row.map((n) => cat.canonTable(n)).filter((k): k is TableKey => !!k && included.has(k))).filter((r) => r.length);
  const map = deps.layoutMap(rows, refs, { labels: overlay.map?.labels, hide: overlay.map?.hide });
  const nodes = new Set(rows.flat());
  for (const node of nodes) {
    const linked = refs.some((r) => (r.from[0] === node && r.to.some(([t]) => t !== node && nodes.has(t))) || (r.to.some(([t]) => t === node) && r.from[0] !== node && nodes.has(r.from[0])));
    if (!linked) warnings.push(`map node ${node} has no join to another map node`);
  }

  const excludedKeys = new Set([...check.membership.excluded].map((k) => cat.norm(k)));
  const isExcluded = (column: ColumnKey) => excludedKeys.has(cat.norm(tableOfRef(column)));
  const payload: Payload = {
    format: "schema-explorer/payload@1",
    title: overlay.title,
    generated,
    fingerprint: identity.schema ?? fingerprint(schema),
    overlay: pageOverlay(overlay),
    snapshot: pageSnapshot(schema, isExcluded, (t) => excludedKeys.has(cat.norm(tableKey(t, schema.defaultSchema)))),
    areas,
    tables,
    refs,
    map,
    counts: { tables: tables.length, columns: tables.reduce((n, t) => n + t.columns.length, 0) },
  };
  if (code) {
    const evidence: CodeJoinsEvidence = {
      codeJoins: code.codeJoins.filter((j) => ![...j.from, ...j.to].some(isExcluded)),
      discriminators: Object.fromEntries(Object.entries(code.discriminators).filter(([c]) => !isExcluded(c))),
    };
    payload.evidence = evidence;
    payload.codeFingerprint = identity.code ?? codeFingerprint(code);
  }
  return { payload, warnings, rejected, pending, inferred, conflicts };
}
