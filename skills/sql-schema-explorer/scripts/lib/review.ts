// Review sheet: the only thing the model must read. Every listed item counts toward STATUS.
import { estimateTokens } from "../../../../lib/tokens.ts";
import type { Analysis, Overlay, Payload, Schema, TableKey } from "./types.ts";
import { CATCH_ALL_RULE, Catalog, type Check, globMatch, type RefreshResult } from "./overlay.ts";
import type { Resolved } from "./resolve.ts";
import { splitRef } from "./lookup.ts";
import { mentionKey, REFERENCE_LIKE } from "./code/mentions.ts";
import type { CodeScan } from "./code/scan.ts";

export interface RenameCandidate { removed: TableKey; added: TableKey; score: number }

export interface ReviewInput {
  mode: "fresh" | "refresh";
  schema: Schema;
  previous: Schema | null;
  overlay: Overlay;
  analysis: Analysis;
  check: Check;
  resolved: Resolved | null;
  refresh?: RefreshResult;
  canonicalized?: string[];
  renames?: RenameCandidate[];
  changes?: string[];
  /** Decisions in the last build's overlay that the overlay on disk lost, for objects that still exist. */
  removed?: string[];
  /** Code evidence context; absent when no code sources are configured. */
  code?: { scan: CodeScan | null; analysis: Analysis | null; previous: Payload["evidence"] | null; firstScan: boolean; docsDrafted: string[]; notes: string[] };
  reviewPath: string;
}

export interface Review { count: number; full: string; stdout: string }

interface Line { text: string; items: number }
interface Section { title: string; lines: Line[] }

/** What the review prints to stdout, in estimated tokens. The rest stays in the review file. */
export const STDOUT_BUDGET = 3000;
export const REMOVED_CAP = 30;

const one = (text: string): Line => ({ text, items: 1 });
const info = (text: string): Line => ({ text, items: 0 });
/** Counts a group of lines as one decision. */
const asOneItem = (lines: Line[]): Line[] => lines.map((l, i) => (i === 0 ? { ...l, items: 1 } : l));

/** Column-name Jaccard >= 0.6, both sides >= 3 columns, one-to-one by best score. */
export function renameCandidates(previous: Schema, current: Schema): RenameCandidate[] {
  const prev = new Catalog(previous), cur = new Catalog(current);
  const removed = prev.entries.filter((e) => !cur.table(e.key) && e.table.columns.length >= 3);
  const added = cur.entries.filter((e) => !prev.table(e.key) && e.table.columns.length >= 3);
  const pairs: RenameCandidate[] = [];
  for (const r of removed) for (const a of added) {
    const rs = new Set(r.table.columns.map((c) => c.name.toLowerCase())), as = new Set(a.table.columns.map((c) => c.name.toLowerCase()));
    const inter = [...rs].filter((x) => as.has(x)).length;
    const score = inter / (rs.size + as.size - inter);
    if (score >= 0.6) pairs.push({ removed: r.key, added: a.key, score: Math.round(score * 100) / 100 });
  }
  pairs.sort((x, y) => y.score - x.score || x.removed.localeCompare(y.removed) || x.added.localeCompare(y.added));
  const usedR = new Set<string>(), usedA = new Set<string>(), out: RenameCandidate[] = [];
  for (const p of pairs) if (!usedR.has(p.removed) && !usedA.has(p.added)) { usedR.add(p.removed); usedA.add(p.added); out.push(p); }
  return out;
}

export interface Drift {
  addedTables: TableKey[]; removedTables: TableKey[];
  addedColumns: string[]; removedColumns: string[];
  typeChanges: { column: string; from: string; to: string }[];
  renameCandidates: RenameCandidate[];
}

export function drift(previous: Schema | null, current: Schema): Drift {
  if (!previous) return { addedTables: [], removedTables: [], addedColumns: [], removedColumns: [], typeChanges: [], renameCandidates: [] };
  const prev = new Catalog(previous), cur = new Catalog(current);
  const d: Drift = { addedTables: [], removedTables: [], addedColumns: [], removedColumns: [], typeChanges: [], renameCandidates: renameCandidates(previous, current) };
  for (const e of cur.entries) {
    const old = prev.table(e.key);
    if (!old) { d.addedTables.push(e.key); continue; }
    if (!old.table.columns.length) continue; // excluded in the last build: the page stores only its name
    for (const c of e.table.columns) {
      const oc = old.table.columns.find((x) => cur.norm(x.name) === cur.norm(c.name));
      if (!oc) d.addedColumns.push(`${e.key}.${c.name}`);
      else if (oc.type !== c.type || oc.nullable !== c.nullable) d.typeChanges.push({ column: `${e.key}.${c.name}`, from: `${oc.type}${oc.nullable ? " null" : ""}`, to: `${c.type}${c.nullable ? " null" : ""}` });
    }
    for (const oc of old.table.columns) if (!e.columns.has(cur.norm(oc.name))) d.removedColumns.push(`${e.key}.${oc.name}`);
  }
  for (const e of prev.entries) if (!cur.table(e.key)) d.removedTables.push(e.key);
  return d;
}

export function buildReview(input: ReviewInput): Review {
  const { schema, previous, overlay, analysis, check, resolved, mode } = input;
  const cat = new Catalog(schema);
  const prev = previous ? new Catalog(previous) : null;
  const fresh = mode === "fresh";
  const isNewTable = (key: TableKey) => fresh || !prev?.table(key)?.table.columns.length;
  const isNewColumn = (ref: string) => fresh || !prev || !prev.column(ref);
  const m = check.membership;
  const modelTables = m.areas.flatMap((a) => a.tables);
  const sections: Section[] = [];
  const tierOf = new Map<string, string>();
  for (const a of analysis.areas) for (const t of a.tables) tierOf.set(cat.norm(t.name), t.tier);
  const tier = (t: TableKey) => tierOf.get(cat.norm(t)) ?? "low";

  if (fresh) {
    const lines = m.areas.filter((a) => a.tables.length).map((a) => {
      const med = a.tables.filter((t) => tier(t) === "medium"), low = a.tables.filter((t) => tier(t) === "low");
      const high = a.tables.filter((t) => tier(t) === "high");
      return { text: `${a.name}: ${high.join(" ")}${med.length ? `  m: ${med.join(" ")}` : ""}${low.length ? `  l: ${low.join(" ")}` : ""}`, items: med.length + low.length };
    });
    sections.push({ title: "Areas (high unmarked; m = medium, l = low: confirm or move; rename and merge areas freely)", lines });
  } else if (input.refresh?.appended.length) {
    const lines = input.refresh.appended.filter((a) => a.tier !== "high").map((a) => one(`${a.table} -> ${a.area} (${a.tier})`));
    if (lines.length) sections.push({ title: "New tables placed (confirm or move)", lines });
  }

  if (fresh) {
    const lines = (overlay.temporary ?? []).map((p) => info(`"${p}": ${m.temporaryTables.filter((t) => globOrName(cat, p, t)).join(" ") || "(no tables)"}`));
    if (lines.length) sections.push({ title: "Temporary data (keep, add, or remove patterns)", lines: asOneItem(lines) });
  } else if (input.refresh?.addedTemporary.length) {
    sections.push({ title: "Temporary data (new patterns; keep or remove)", lines: input.refresh.addedTemporary.map((t) => one(`"${t.pattern}" added for ${t.tables.join(" ")}`)) });
  }

  /** Up to `count` code lines that use the column. */
  const mentioned = (column: string, count: number) => {
    const sites = input.code?.scan?.mentions[mentionKey(splitRef(column)[1])] ?? [];
    return sites.slice(0, count).map((s) => `  ${s.path}:${s.line}`).join("");
  };
  if (resolved) {
    // Catch-all rejection rules are warnings, shown first because they hide the guesses this section would list.
    const lines: Line[] = resolved.warnings.filter((w) => CATCH_ALL_RULE.test(w)).map((w) => info(`warn  ${w}`));
    const temporaryTable = (column: string) => m.temporary.has(cat.column(column)?.entry.key ?? "");
    for (const p of resolved.pending.filter((p) => p.reason === "polymorphic" && isNewColumn(p.column) && !temporaryTable(p.column))) {
      const table = p.column.slice(0, p.column.lastIndexOf("."));
      const values = (p.by ? schema.discriminators[`${table}.${p.by}`] ?? input.code?.scan?.discriminators[`${table}.${p.by}`] ?? input.code?.previous?.discriminators[`${table}.${p.by}`] : undefined) ?? p.values ?? [];
      const targets = input.code?.scan?.polymorphic[p.column] ?? [];
      lines.push(one(`poly  ${p.column}${p.by ? ` by ${p.by}` : " (no discriminator found)"}${values.length ? ` values ${values.join("|")}` : ""}${targets.length ? ` models point it at ${targets.join(", ")}` : mentioned(p.column, 1)}`));
    }
    for (const p of resolved.pending.filter((p) => p.reason !== "polymorphic" && isNewColumn(p.column) && !temporaryTable(p.column))) {
      lines.push(one(`${p.reason === "low" ? "low " : "ambi"}  ${p.column} -> ${p.to.join(" | ")} (${p.rule})${mentioned(p.column, 1)}`));
    }
    const audit = new Map<string, { columns: Set<string>; tables: Set<string> }>();
    for (const r of resolved.inferred.filter((r) => /audit/i.test(r.rule) && isNewColumn(r.column))) {
      const g = audit.get(r.to) ?? { columns: new Set(), tables: new Set() };
      const i = r.column.lastIndexOf(".");
      g.columns.add(r.column.slice(i + 1));
      g.tables.add(r.column.slice(0, i));
      audit.set(r.to, g);
    }
    for (const [to, g] of [...audit].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(one(`audit ${[...g.columns].sort().join(", ")} -> ${to} on ${g.tables.size} tables: ${[...g.tables].sort().join(" ")} (shown as inferred; reject exceptions with null or a joinRule)`));
    }
    if (lines.length) sections.push({ title: "Joins to decide (poly: give to/by/when; low/ambi: confirm or null)", lines });
  }

  if (input.code) {
    sections.push(...fromCode(input, input.code, cat, fresh, isNewColumn, isNewTable, modelTables));
    sections.push(...possibleLinks(input, cat, (c) => fresh || !!input.code?.firstScan || isNewColumn(c), modelTables, mentioned));
  }

  if (input.removed?.length) {
    // One item: the model restores or confirms them in the same overlay edit.
    const lines = input.removed.slice(0, REMOVED_CAP).map(info);
    if (input.removed.length > REMOVED_CAP) lines.push(info(`… ${input.removed.length - REMOVED_CAP} more`));
    sections.push({ title: `Decisions removed since last build (${input.removed.length}; restore them or confirm the removal)`, lines: asOneItem(lines) });
  }

  if (input.renames?.length) {
    sections.push({ title: "Rename candidates", lines: input.renames.map((r) => one(`${r.removed} -> ${r.added} (column overlap ${r.score}): move its descriptions, notes, and joins, or keep it as a new table`)) });
  }

  const broken = [...(input.refresh?.broken ?? []), ...check.errors];
  if (broken.length) sections.push({ title: "Overlay problems (fix before build)", lines: broken.map(one) });

  const described = (key: TableKey) => !!(overlay.tables?.[key] ?? cat.table(key)?.table.comment);
  const refsOf = (key: TableKey) => [...new Set((resolved?.payload.refs ?? []).filter((r) => r.from[0] === key).flatMap((r) => r.to.map(([t]) => t)).filter((t) => t !== key))];
  const entityLines = modelTables.filter((k) => analysis.kinds[k] === "entity" && !described(k) && isNewTable(k)).map((k) => {
    const cols = cat.known(k).table.columns.map((c) => c.name);
    const to = refsOf(k);
    return one(`${k}: ${cols.length > 12 ? `${cols.slice(0, 12).join(" ")} …` : cols.join(" ")}${to.length ? ` -> ${to.join(" ")}` : ""}`);
  });
  if (entityLines.length) sections.push({ title: "Descriptions needed (one sentence each, in overlay tables)", lines: entityLines });
  const linkLines = modelTables.filter((k) => analysis.kinds[k] === "junction" && !described(k) && isNewTable(k)).map((k) => one(`${k}: ${cat.known(k).table.columns.map((c) => c.name).join(" ")}`));
  if (linkLines.length) sections.push({ title: "Link tables needing words", lines: linkLines });

  if (fresh && overlay.map?.rows.length) {
    const lines = overlay.map.rows.map((r, i) => info(`${i + 1}: ${r.join(" ")}`));
    sections.push({ title: "Map rows (proposed; edit map.rows)", lines: asOneItem(lines) });
  }

  const count = sections.reduce((n, s) => n + s.lines.reduce((k, l) => k + l.items, 0), 0);
  const views = schema.tables.filter((t) => t.kind === "view").length;
  const fks = schema.tables.reduce((n, t) => n + t.foreignKeys.length, 0);
  const kinds = { fk: 0, confirmed: 0, code: 0, inferred: 0 };
  for (const r of resolved?.payload.refs ?? []) kinds[r.kind]++;
  const header = `# Review: ${schema.database} (${schema.tables.length - views} tables, ${views} views, ${fks} declared FKs; refs fk ${kinds.fk}, confirmed ${kinds.confirmed}, code ${kinds.code}, inferred ${kinds.inferred}; ${m.temporaryTables.length} temporary, ${m.excluded.size} excluded)`;
  const notes: string[] = [];
  if (input.canonicalized?.length) notes.push(`Canonicalized ${input.canonicalized.length} names to catalog case (e.g. ${input.canonicalized.slice(0, 3).join("; ")}).`);
  // Missing descriptions are already items above.
  const warnings = [...check.warnings, ...(resolved?.warnings ?? [])].filter((w) => !/^entity table .+ has no description$/.test(w) && !CATCH_ALL_RULE.test(w));
  const tail: Section[] = [];
  if (warnings.length) tail.push({ title: `Warnings (${warnings.length}; do not block)`, lines: warnings.map(info) });
  if (input.changes?.length) tail.push({ title: `Overlay changes made by prepare (${input.changes.length})`, lines: input.changes.map(info) });

  const all = [...sections, ...tail];
  const full = `${[header, ...notes, ...all.flatMap((s) => [`## ${s.title}`, ...s.lines.map((l) => l.text)])].join("\n")}\n`;

  const out: string[] = [header, ...notes];
  let used = estimateTokens(out.join("\n"));
  let hiddenItems = 0, hiddenLines = 0, overflow = false;
  const pointerCost = estimateTokens(`\n+99999 more items (99999 lines) in ${input.reviewPath}`);
  for (const s of all) {
    const head = `## ${s.title}`;
    let headed = false;
    for (const line of s.lines) {
      const cost = estimateTokens(`\n${line.text}`) + (headed ? 0 : estimateTokens(`\n${head}`));
      // The pointer to the rest is reserved, so it fits too.
      if (overflow || used + cost + pointerCost > STDOUT_BUDGET) { overflow = true; hiddenLines++; hiddenItems += line.items; continue; }
      if (!headed) { out.push(head); headed = true; }
      out.push(line.text);
      used += cost;
    }
  }
  if (hiddenLines) out.push(`+${hiddenItems} more items (${hiddenLines} lines) in ${input.reviewPath}`);
  return { count, full, stdout: `${out.join("\n")}\n` };
}

function globOrName(cat: Catalog, pattern: string, key: TableKey): boolean {
  return pattern.includes("*") ? globMatch(pattern, key, cat.schema.caseSensitive) : cat.norm(pattern) === cat.norm(key);
}

const CODE_CAP = 25;
const LINK_CAP = 15;
/** Suffixes that mark a reference less often: `postal_code`, `phone_no`. */
const WEAK_SUFFIX = /(?:code|num|no|key)$/i;

/** Leads for the model: relationships in code that do not fit the catalog, and reference-like columns that nothing explains. */
function possibleLinks(input: ReviewInput, cat: Catalog, isNew: (column: string) => boolean, modelTables: TableKey[], mentioned: (column: string, count: number) => string): Section[] {
  const scan = input.code?.scan, { resolved } = input;
  if (!scan || !resolved) return [];
  const explained = new Set([
    ...resolved.payload.refs.map((r) => r.from.join(".")), ...resolved.pending.map((p) => p.column), ...Object.keys(input.overlay.joins ?? {}),
    ...scan.joins.flatMap((j) => (j.from.length > 1 ? j.from : [])),
  ].map((c) => cat.norm(c)));
  const open = new Map<string, { name: string; columns: string[] }>();
  for (const key of modelTables) {
    const { table } = cat.known(key);
    for (const { name } of table.columns) {
      const column = `${key}.${name}`;
      if (!REFERENCE_LIKE.test(name) || explained.has(cat.norm(column)) || (table.primaryKey.length === 1 && table.primaryKey[0] === name) || !isNew(column) || !mentioned(column, 1)) continue;
      const group = open.get(mentionKey(name));
      if (group) group.columns.push(column); else open.set(mentionKey(name), { name, columns: [column] });
    }
  }
  const groups = [...open.values()].filter((g) => !WEAK_SUFFIX.test(g.name) || g.columns.length > 1).sort((a, b) => b.columns.length - a.columns.length || a.name.localeCompare(b.name));
  const capped = (lines: string[], rest: string) => [...lines.slice(0, LINK_CAP).map(info), ...(lines.length > LINK_CAP ? [info(`… ${lines.length - LINK_CAP} more (${rest} in code.json)`)] : [])];
  const lines = [
    ...capped((input.mode === "fresh" || input.code?.firstScan ? scan.unmatched : []).map((u) => `stated ${u.text}  ${u.site.path}:${u.site.line}`), "`unmatched`"),
    ...capped(groups.map((g) => {
      const tables = g.columns.map((c) => splitRef(c)[0]);
      return `open   ${g.name} on ${tables.slice(0, 5).join(", ")}${tables.length > 5 ? ` and ${tables.length - 5} more` : ""}${mentioned(g.columns[0] ?? "", 2)}`;
    }), "`mentions`"),
  ];
  return lines.length ? [{ title: "Possible links (optional; stated = in code, but its columns are not in the database; open = no target found. Read the cited lines and add a join when they show one)", lines }] : [];
}

/** "From code": counts, low pairs, overridden code joins, composites, tables the code never uses, first-scan file counts. */
function fromCode(input: ReviewInput, c: NonNullable<ReviewInput["code"]>, cat: Catalog, fresh: boolean, isNewColumn: (r: string) => boolean, isNewTable: (t: TableKey) => boolean, modelTables: TableKey[]): Section[] {
  const lines: Line[] = [];
  const codeJoins = (c.analysis?.joins ?? []).filter((j) => j.evidence.includes("code"));
  const high = codeJoins.filter((j) => j.tier === "high").length, medium = codeJoins.filter((j) => j.tier === "medium").length;
  const low = codeJoins.filter((j) => j.tier === "low");
  const st = c.scan?.stats;
  if (st) lines.push(info(`accepted ${high} high + ${medium} medium code joins (${codeJoins.filter((j) => j.tier !== "low" && j.with?.length).length} composite); ${low.length} low; scanned ${st.files} files, ${st.statements} distinct SQL statements (${st.duplicateStatements} copies skipped)`));
  const tools = Object.entries(st?.tools ?? {}).filter(([, t]) => t.stated);
  if (tools.length) lines.push(info(`relationships in models and queries (found in the database / stated): ${tools.map(([name, t]) => `${name} ${t.matched}/${t.stated}`).join(", ")}`));
  for (const n of c.notes) lines.push(info(n));
  if (c.scan && (c.firstScan || fresh)) lines.push(info(`files per directory: ${Object.entries(c.scan.files).map(([d, n]) => `${d} ${n}`).join(", ")} (exclude legacy copies with --code-exclude)`));
  const site = (from: string, to: string[]) => {
    const hit = c.scan?.joins.find((j) => cat.norm(j.from[0] ?? "") === cat.norm(from) && to.some((t) => j.to.some((x) => cat.norm(x) === cat.norm(t))));
    const s = hit?.sites[0];
    return s ? `  ${s.path}:${s.line}` : "";
  };
  const previousFrom = new Set((c.previous?.codeJoins ?? []).map((j) => cat.norm(j.from[0] ?? "")));
  const isNewCode = (col: string) => fresh || c.firstScan || isNewColumn(col) || !previousFrom.has(cat.norm(col));
  const decided = new Set(Object.keys(input.overlay.joins ?? {}).map((k) => cat.norm(k)));
  const lowShown = low.filter((j) => !decided.has(cat.norm(j.from)) && (fresh || c.firstScan || isNewColumn(j.from)));
  for (const j of lowShown.slice(0, CODE_CAP)) lines.push(one(`low   ${j.from} = ${j.to.join(" | ")}${j.with?.length ? ` with ${j.with.map(([a, b]) => (a === b ? a : `${a} = ${b}`)).join(", ")}` : ""} (${j.rule})${site(j.from, j.to)}`));
  if (lowShown.length > CODE_CAP) lines.push({ text: `… ${lowShown.length - CODE_CAP} more low code pairs (in ${input.reviewPath})`, items: lowShown.length - CODE_CAP });
  for (const k of (input.resolved?.conflicts ?? []).filter((k) => isNewCode(k.column))) {
    lines.push(one(`conflict ${k.column}: code says ${k.code.join(" | ")}, ${k.by} says ${k.overlay ? k.overlay.join(" | ") : "null"} (overlay wins; keep or remove the override)${site(k.column, k.code)}`));
  }
  const composites = codeJoins.flatMap((j) => (j.tier !== "low" && j.with?.length ? `${j.from} + ${j.with.map(([a]) => a).join(" + ")} -> ${j.to[0]}` : []));
  if (composites.length && (fresh || c.firstScan)) lines.push(info(`composite joins: ${composites.slice(0, 10).join("; ")}${composites.length > 10 ? `; … ${composites.length - 10} more` : ""}`));
  if (c.scan) {
    const { usage } = c.scan;
    const all = modelTables.filter((t) => usage[t] === 0 && cat.table(t)?.table.kind === "table");
    const unused = fresh || c.firstScan ? all : all.filter(isNewTable);
    if (unused.length) lines.push(one(`unused by code (${unused.length}): ${unused.slice(0, 40).join(" ")}${unused.length > 40 ? " …" : ""} (keep, move to temporary, or explain)`));
  }
  if (c.docsDrafted.length) lines.push(info(`descriptions drafted from code comments (check wording): ${c.docsDrafted.join(" ")}`));
  return lines.length ? [{ title: "From code (facts are applied; decide only the listed items)", lines }] : [];
}