// Overlay: names, globs, membership (exclude > temporary > explicit > glob), validation, draft, refresh.
import { getOrAdd, itemAt, need, tableOfRef } from "./lookup.ts";
import type { Analysis, ColumnKey, JoinSpec, Overlay, Schema, SchemaTable, TableKey, Tier } from "./types.ts";
import { tableKey } from "./normalize.ts";

export const VIEWS_AREA = "Views";
export const TEMPORARY_AREA = "Temporary data";
export const OTHER_AREA = "Other";

// ---------- catalog ----------

export interface Entry { key: TableKey; table: SchemaTable; columns: Map<string, string> }

export class Catalog {
  readonly entries: Entry[];
  private readonly byKey = new Map<string, Entry>();
  readonly schema: Schema;
  constructor(schema: Schema) {
    this.schema = schema;
    this.entries = schema.tables.map((table) => ({
      key: tableKey(table, schema.defaultSchema),
      table,
      columns: new Map(table.columns.map((c) => [this.norm(c.name), c.name])),
    }));
    for (const e of this.entries) this.byKey.set(this.norm(e.key), e);
  }
  norm(s: string): string { return this.schema.caseSensitive ? s : s.toLowerCase(); }
  table(name: string): Entry | undefined { return this.byKey.get(this.norm(name)); }
  /** The entry for a table that is known to be in the catalog. */
  known(key: TableKey): Entry { return need(this.byKey, this.norm(key)); }
  /** Catalog spelling of a column; an unknown name is returned as given. */
  columnName(entry: Entry, name: string): string { return entry.columns.get(this.norm(name)) ?? name; }
  columnType(ref: ColumnKey): string | undefined {
    const hit = this.column(ref);
    return hit?.entry.table.columns.find((c) => c.name === hit.column)?.type;
  }
  column(ref: string): { entry: Entry; column: string } | undefined {
    const dot = ref.lastIndexOf(".");
    if (dot <= 0) return undefined;
    const entry = this.table(ref.slice(0, dot));
    const column = entry?.columns.get(this.norm(ref.slice(dot + 1)));
    return entry && column ? { entry, column } : undefined;
  }
  canonTable(name: string): TableKey | undefined { return this.table(name)?.key; }
  canonColumn(ref: string): ColumnKey | undefined {
    const hit = this.column(ref);
    return hit ? `${hit.entry.key}.${hit.column}` : undefined;
  }
  /** "did you mean" hint for an unknown table or column ref. */
  suggest(name: string, column = false): string {
    const candidates = column
      ? (() => {
          const dot = name.lastIndexOf(".");
          const entry = dot > 0 ? this.table(name.slice(0, dot)) : undefined;
          return entry ? [...entry.columns.values()].map((c) => `${entry.key}.${c}`) : this.entries.map((e) => e.key);
        })()
      : this.entries.map((e) => e.key);
    let best = "", score = Infinity;
    for (const c of candidates) {
      const d = distance(name.toLowerCase(), c.toLowerCase());
      if (d < score) { best = c; score = d; }
    }
    return best && score <= Math.max(3, Math.floor(name.length / 3)) ? ` (did you mean ${best}?)` : "";
  }
}

/** Levenshtein edit distance. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (const [i, ca] of [...a].entries()) {
    const next = [i + 1];
    for (const [j, cb] of [...b].entries()) next.push(Math.min(itemAt(next, j) + 1, itemAt(row, j + 1) + 1, itemAt(row, j) + (ca === cb ? 0 : 1)));
    row = next;
  }
  return itemAt(row, row.length - 1);
}

// ---------- globs ----------

export const isGlob = (s: string) => s.includes("*");

/** Each dot-separated segment may have a leading and/or trailing `*` only. */
export function globError(pattern: string): string | null {
  if (!pattern) return "empty pattern";
  for (const seg of pattern.split(".")) {
    if (!seg) return "empty name segment";
    if (seg.slice(1, -1).includes("*")) return "`*` is allowed only at the start or end of a name segment";
  }
  return null;
}

function segmentRegex(seg: string): string {
  const lead = seg.startsWith("*"), trail = seg.length > 1 && seg.endsWith("*");
  const core = seg.slice(lead ? 1 : 0, trail ? -1 : undefined).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `${lead ? ".*" : ""}${core}${trail ? ".*" : ""}`;
}

export function globMatch(pattern: string, text: string, caseSensitive: boolean): boolean {
  const ps = pattern.split("."), ts = text.split(".");
  if (ps.length !== ts.length) return false;
  return ps.every((p, i) => new RegExp(`^${segmentRegex(p)}$`, caseSensitive ? "" : "i").test(itemAt(ts, i)));
}

/** joinRules.match: `<tableGlob>.<columnGlob>`. */
export function ruleMatch(pattern: string, ref: ColumnKey, caseSensitive: boolean): boolean {
  const p = pattern.lastIndexOf("."), r = ref.lastIndexOf(".");
  if (p <= 0 || r <= 0) return false;
  return globMatch(pattern.slice(0, p), ref.slice(0, r), caseSensitive) && globMatch(pattern.slice(p + 1), ref.slice(r + 1), caseSensitive);
}

// ---------- shape ----------

const topKeys: (keyof Overlay)[] = ["version", "title", "source", "include", "exclude", "temporary", "areas", "tables", "notes", "joinRules", "joins", "map"];
/** Unvalidated JSON object: any key may be present, with any value. Known names are listed so they can be read as properties. */
type Loose = Record<string, unknown> & {
  [K in keyof Overlay | "kind" | "path" | "code" | "dialect" | "server" | "database" | "exclude" | "views" | "match" | "to" | "by" | "when" | "with" | "why" | "rows" | "labels" | "hide"]?: unknown;
};
const isObj = (v: unknown): v is Loose => !!v && typeof v === "object" && !Array.isArray(v);
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

export function shapeErrors(o: unknown): string[] {
  const e: string[] = [];
  if (!isObj(o)) return ["overlay: must be a JSON object"];
  for (const k of Object.keys(o)) if (!(topKeys as string[]).includes(k)) e.push(`${k}: unknown field`);
  if (o.version !== 1) e.push("version: must be 1");
  if (typeof o.title !== "string" || !o.title.trim()) e.push("title: required non-empty string");
  const s = o.source;
  if (!isObj(s)) e.push("source: required object");
  else if (s.kind === "file") {
    if (typeof s.path !== "string" || !s.path) e.push("source.path: required string");
    for (const k of Object.keys(s)) if (!["kind", "path", "code"].includes(k)) e.push(`source.${k}: unknown field`);
  } else {
    if (!["mssql", "postgres", "mysql", "sqlite"].includes(String(s.dialect))) e.push('source.dialect: "mssql", "postgres", "mysql", or "sqlite" (or use {"kind":"file","path":...})');
    if (s.server !== null && typeof s.server !== "string") e.push("source.server: string or null");
    if (typeof s.database !== "string" || !s.database) e.push("source.database: required string");
    if (s.path !== undefined && (typeof s.path !== "string" || s.dialect !== "sqlite")) e.push("source.path: string, for a SQLite file only");
    for (const k of Object.keys(s)) if (!["dialect", "server", "database", "path", "code"].includes(k)) e.push(`source.${k}: unknown field`);
  }
  if (isObj(s) && s.code !== undefined) {
    if (!Array.isArray(s.code)) e.push("source.code: must be an array of paths or {path, exclude}");
    else s.code.forEach((c: unknown, i: number) => {
      if (typeof c === "string") { if (!c) e.push(`source.code[${i}]: empty path`); return; }
      if (!isObj(c) || typeof c.path !== "string" || !c.path || (c.exclude !== undefined && !isStrArr(c.exclude)) || Object.keys(c).some((k) => k !== "path" && k !== "exclude")) e.push(`source.code[${i}]: must be a path or {"path": "...", "exclude": ["glob", ...]}`);
    });
  }
  if (o.include !== undefined && (!isObj(o.include) || (o.include.views !== undefined && typeof o.include.views !== "boolean") || Object.keys(o.include).some((k) => k !== "views"))) e.push("include: must be {\"views\": boolean}");
  for (const k of ["exclude", "temporary"]) if (o[k] !== undefined && !isStrArr(o[k])) e.push(`${k}: must be an array of names or globs`);
  if (!isObj(o.areas)) e.push("areas: required object of area name -> table names/globs");
  else for (const [name, list] of Object.entries(o.areas)) if (!isStrArr(list)) e.push(`areas.${name}: must be an array of table names or globs`);
  for (const k of ["tables", "notes"]) {
    if (o[k] === undefined) continue;
    if (!isObj(o[k])) e.push(`${k}: must be an object of name -> text`);
    else for (const [key, v] of Object.entries(o[k])) if (typeof v !== "string") e.push(`${k}.${key}: must be a string`);
  }
  if (o.joinRules !== undefined) {
    if (!Array.isArray(o.joinRules)) e.push("joinRules: must be an array");
    else o.joinRules.forEach((r: unknown, i: number) => {
      if (!isObj(r) || typeof r.match !== "string" || !(r.to === null || typeof r.to === "string") || Object.keys(r).some((k) => k !== "match" && k !== "to")) e.push(`joinRules[${i}]: must be {"match": "Table.column glob", "to": "Table.column" | null}`);
    });
  }
  if (o.joins !== undefined) {
    if (!isObj(o.joins)) e.push("joins: must be an object of Table.column -> spec or null");
    else for (const [key, spec] of Object.entries(o.joins)) {
      if (spec === null) continue;
      if (!isObj(spec) || !isStrArr(spec.to)) { e.push(`joins.${key}: must be null or {"to": [...], "by"?, "when"?}`); continue; }
      if (!spec.to.length) e.push(`joins.${key}.to: must list at least one Table.column`);
      if (spec.by !== undefined && typeof spec.by !== "string") e.push(`joins.${key}.by: must be a column name`);
      if (spec.when !== undefined && typeof spec.when !== "string" && !(isObj(spec.when) && Object.values(spec.when).every((v) => typeof v === "string"))) e.push(`joins.${key}.when: string or object of target -> value`);
      if (spec.with !== undefined && !(isObj(spec.with) && Object.values(spec.with).every((v) => typeof v === "string"))) e.push(`joins.${key}.with: object of companion column -> target column`);
      if (spec.why !== undefined && typeof spec.why !== "string") e.push(`joins.${key}.why: must be a string`);
      for (const k of Object.keys(spec)) if (!["to", "by", "when", "with", "why"].includes(k)) e.push(`joins.${key}.${k}: unknown field`);
    }
  }
  if (o.map !== undefined) {
    const m = o.map;
    if (!isObj(m) || !Array.isArray(m.rows) || !m.rows.every(isStrArr)) e.push("map.rows: must be an array of arrays of table names");
    else {
      if (m.labels !== undefined && !(isObj(m.labels) && Object.values(m.labels).every((v) => typeof v === "string"))) e.push("map.labels: object of Table.column -> label");
      if (m.hide !== undefined && !isStrArr(m.hide)) e.push("map.hide: array of Table.column");
      for (const k of Object.keys(m)) if (!["rows", "labels", "hide"].includes(k)) e.push(`map.${k}: unknown field`);
    }
  }
  return e;
}

// ---------- membership ----------

export interface Membership {
  excluded: Set<TableKey>;
  temporary: Set<TableKey>;
  areas: { name: string; tables: TableKey[] }[];
  views: TableKey[];
  temporaryTables: TableKey[];
  areaOf: Map<TableKey, string>;
  unassigned: TableKey[];
  errors: string[];
  warnings: string[];
}

function matchList(cat: Catalog, list: string[] | undefined, kinds: ("table" | "view")[], field: string, errors: string[], warnings: string[]): Map<TableKey, string> {
  const hits = new Map<TableKey, string>();
  for (const item of list ?? []) {
    if (isGlob(item)) {
      const err = globError(item);
      if (err) { errors.push(`${field}: "${item}": ${err}`); continue; }
      let n = 0;
      for (const e of cat.entries) if (kinds.includes(e.table.kind) && globMatch(item, e.key, cat.schema.caseSensitive)) { n++; if (!hits.has(e.key)) hits.set(e.key, item); }
      if (!n) warnings.push(`${field}: glob "${item}" matches nothing`);
    } else {
      const e = cat.table(item);
      if (!e) errors.push(`${field}: unknown table ${item}${cat.suggest(item)}`);
      else if (isGlob(hits.get(e.key) ?? "*")) hits.set(e.key, item); // a name outranks a glob
    }
  }
  return hits;
}

export function membership(cat: Catalog, overlay: Overlay): Membership {
  const errors: string[] = [], warnings: string[] = [];
  const cs = cat.schema.caseSensitive;
  const excludedBy = matchList(cat, overlay.exclude, ["table", "view"], "exclude", errors, warnings);
  const temporaryBy = matchList(cat, overlay.temporary, ["table"], "temporary", errors, warnings);
  for (const k of excludedBy.keys()) temporaryBy.delete(k);
  const excluded = new Set(excludedBy.keys()), temporary = new Set(temporaryBy.keys());
  const showViews = overlay.include?.views !== false;
  const areaItems = Object.entries(overlay.areas ?? {});
  const explicit = new Map<TableKey, string>();
  for (const [area, items] of areaItems) {
    for (const item of items) {
      if (isGlob(item)) {
        const err = globError(item);
        if (err) errors.push(`areas.${area}: "${item}": ${err}`);
        continue;
      }
      const e = cat.table(item);
      if (!e) { errors.push(`areas.${area}: unknown table ${item}${cat.suggest(item)}`); continue; }
      const excluder = excludedBy.get(e.key);
      if (excluder !== undefined) {
        if (!isGlob(excluder)) errors.push(`${e.key} is both in exclude and in areas.${area}`);
        else warnings.push(`areas.${area}: ${e.key} is excluded by "${excluder}" and omitted`);
        continue;
      }
      if (temporary.has(e.key)) { warnings.push(`areas.${area}: ${e.key} matches temporary "${temporaryBy.get(e.key)}"; shown under ${TEMPORARY_AREA}`); continue; }
      if (e.table.kind === "view" && !showViews) { warnings.push(`areas.${area}: view ${e.key} omitted because include.views is false`); continue; }
      const prev = explicit.get(e.key);
      if (prev !== undefined) { errors.push(`${e.key} is listed in more than one area (${prev}, ${area})`); continue; }
      explicit.set(e.key, area);
    }
  }
  // Area globs: tables only, after exclude/temporary/explicit.
  const globAreas = new Map<TableKey, { area: string; glob: string }[]>();
  for (const [area, items] of areaItems) {
    for (const item of items) {
      if (!isGlob(item) || globError(item)) continue;
      let n = 0;
      for (const e of cat.entries) {
        if (e.table.kind !== "table" || excluded.has(e.key) || !globMatch(item, e.key, cs)) continue;
        n++;
        if (temporary.has(e.key) || explicit.has(e.key)) continue;
        getOrAdd(globAreas, e.key, () => []).push({ area, glob: item });
      }
      if (!n) warnings.push(`areas.${area}: glob "${item}" matches nothing`);
    }
  }
  const areaOf = new Map<TableKey, string>(explicit);
  const viaGlob = new Map<TableKey, string>();
  for (const [key, hits] of globAreas) {
    if (hits.length > 1) { errors.push(`${key} matches several area globs (${hits.map((h) => `${h.area}: "${h.glob}"`).join(", ")}); list it explicitly in one area or narrow a glob`); continue; }
    for (const hit of hits) { areaOf.set(key, hit.area); viaGlob.set(key, hit.glob); }
  }
  const areas = areaItems.map(([name, items]) => {
    const tables: TableKey[] = [];
    for (const item of items) {
      if (isGlob(item)) {
        for (const e of [...cat.entries].sort((a, b) => a.key.localeCompare(b.key))) if (viaGlob.get(e.key) === item && areaOf.get(e.key) === name && !tables.includes(e.key)) tables.push(e.key);
      } else {
        const e = cat.table(item);
        if (e && explicit.get(e.key) === name && !tables.includes(e.key)) tables.push(e.key);
      }
    }
    return { name, tables };
  });
  const sorted = [...cat.entries].sort((a, b) => a.key.localeCompare(b.key));
  const views = showViews ? sorted.filter((e) => e.table.kind === "view" && !excluded.has(e.key) && !areaOf.has(e.key)).map((e) => e.key) : [];
  const temporaryTables = sorted.filter((e) => temporary.has(e.key)).map((e) => e.key);
  const unassigned = sorted.filter((e) => e.table.kind === "table" && !excluded.has(e.key) && !temporary.has(e.key) && !areaOf.has(e.key)).map((e) => e.key);
  for (const key of unassigned) errors.push(`table ${key} is not in any area`);
  return { excluded, temporary, areas, views, temporaryTables, areaOf, unassigned, errors, warnings };
}

// ---------- validation ----------

export interface Check { errors: string[]; warnings: string[]; membership: Membership }

const hasNewline = (s: string) => /[\r\n]/.test(s);

export function checkOverlay(cat: Catalog, overlay: Overlay, duplicates: string[] = []): Check {
  const shape = shapeErrors(overlay);
  const empty: Membership = { excluded: new Set(), temporary: new Set(), areas: [], views: [], temporaryTables: [], areaOf: new Map(), unassigned: [], errors: [], warnings: [] };
  if (shape.length) return { errors: shape, warnings: [], membership: empty };
  const errors: string[] = [], warnings: string[] = [];
  for (const d of duplicates) errors.push(d.startsWith("areas.") ? `duplicate area name ${d.slice(6)}` : `duplicate key ${d}`);
  const seen = new Map<string, string>();
  for (const [name, items] of Object.entries(overlay.areas)) {
    const lower = name.toLowerCase();
    if (seen.has(lower)) errors.push(`duplicate area name ${name} (also ${seen.get(lower)})`);
    seen.set(lower, name);
    if ([VIEWS_AREA, TEMPORARY_AREA].some((r) => r.toLowerCase() === lower)) errors.push(`area name ${name} is reserved for the automatic area`);
    if (!items.length) errors.push(`area ${name} is empty`);
  }
  const m = membership(cat, overlay);
  errors.push(...m.errors);
  warnings.push(...m.warnings);
  for (const a of m.areas) if (overlay.areas[a.name]?.length && !a.tables.length) warnings.push(`area ${a.name} has no tables after exclude/temporary/glob rules; it is not shown`);
  const shown = m.areas.filter((a) => a.tables.length);
  if (shown.length > 12) warnings.push(`${shown.length} areas; consider merging to 12 or fewer`);
  for (const a of shown) if (a.tables.length === 1) warnings.push(`area ${a.name} has only 1 table`);
  if (shown.some((a) => a.name === OTHER_AREA)) warnings.push(`area ${OTHER_AREA} is present; move its tables into domain areas`);

  for (const [key, text] of Object.entries(overlay.tables ?? {})) {
    if (!cat.table(key)) errors.push(`tables: unknown table ${key}${cat.suggest(key)}`);
    if (hasNewline(text)) errors.push(`tables.${key}: description contains a newline`);
  }
  for (const [key, text] of Object.entries(overlay.notes ?? {})) {
    if (!cat.column(key)) errors.push(`notes: unknown column ${key}${cat.suggest(key, true)}`);
    if (hasNewline(text)) errors.push(`notes.${key}: note contains a newline`);
  }
  for (const [key, spec] of Object.entries(overlay.joins ?? {})) {
    const from = cat.column(key);
    if (!from) { errors.push(`joins: unknown column ${key}${cat.suggest(key, true)}`); continue; }
    if (!spec) continue;
    const targets = spec.to.map((t) => cat.canonColumn(t));
    spec.to.forEach((t, i) => { if (!targets[i]) errors.push(`joins.${key}.to: unknown column ${t}${cat.suggest(t, true)}`); });
    if (spec.by !== undefined && !from.entry.columns.has(cat.norm(spec.by))) errors.push(`joins.${key}.by: ${spec.by} is not a column of ${from.entry.key}`);
    if (spec.to.length > 1 && spec.by === undefined) errors.push(`joins.${key}: polymorphic join (several targets) needs "by", the discriminator column`);
    if (typeof spec.when === "string" && spec.to.length !== 1) errors.push(`joins.${key}.when: a string value needs exactly one target; use an object of target -> value`);
    if (spec.when && typeof spec.when === "object") {
      const canon = new Set(targets.flatMap((t) => (t ? cat.norm(t) : [])));
      for (const t of Object.keys(spec.when)) if (!canon.has(cat.norm(cat.canonColumn(t) ?? t))) errors.push(`joins.${key}.when: ${t} is not in "to"`);
    }
    if (spec.with) {
      if (spec.to.length !== 1) errors.push(`joins.${key}.with: a composite join needs exactly one target in "to"`);
      else {
        const target = targets[0] ? cat.column(targets[0])?.entry : undefined;
        for (const [f, t] of Object.entries(spec.with)) {
          if (!from.entry.columns.has(cat.norm(f))) errors.push(`joins.${key}.with: ${f} is not a column of ${from.entry.key}`);
          if (target && !target.columns.has(cat.norm(t))) errors.push(`joins.${key}.with: ${t} is not a column of ${target.key}`);
        }
      }
    }
    if (spec.why !== undefined && /[\r\n]/.test(spec.why)) errors.push(`joins.${key}.why: contains a newline`);
    for (const t of targets) if (t && m.excluded.has(tableOfRef(t))) warnings.push(`joins.${key}: target ${t} is excluded and not shown`);
  }
  (overlay.joinRules ?? []).forEach((rule, i) => {
    const err = globError(rule.match);
    if (err || rule.match.lastIndexOf(".") <= 0) errors.push(`joinRules[${i}].match: "${rule.match}": ${err ?? "must be <tableGlob>.<columnGlob>"}`);
    else if (!cat.entries.some((e) => [...e.columns.values()].some((c) => ruleMatch(rule.match, `${e.key}.${c}`, cat.schema.caseSensitive)))) warnings.push(`joinRules[${i}]: "${rule.match}" matches nothing`);
    if (rule.to !== null && !cat.column(rule.to)) errors.push(`joinRules[${i}].to: unknown column ${rule.to}${cat.suggest(rule.to, true)}`);
  });
  if (overlay.map) {
    const rowOf = new Map<TableKey, number>();
    overlay.map.rows.forEach((row, r) => {
      if (row.length > 6) warnings.push(`map.rows[${r}] has ${row.length} tables; keep rows to 6 or fewer`);
      for (const name of row) {
        const e = cat.table(name);
        if (!e) { errors.push(`map.rows[${r}]: unknown table ${name}${cat.suggest(name)}`); continue; }
        if (m.excluded.has(e.key)) errors.push(`map.rows[${r}]: ${e.key} is excluded`);
        if (rowOf.has(e.key)) errors.push(`map: ${e.key} appears more than once in rows`);
        rowOf.set(e.key, r);
      }
    });
    if (overlay.map.rows.length > 3) warnings.push(`map has ${overlay.map.rows.length} rows; keep to 3 or fewer`);
    for (const key of Object.keys(overlay.map.labels ?? {})) if (!cat.column(key)) errors.push(`map.labels: unknown column ${key}${cat.suggest(key, true)}`);
    for (const key of overlay.map.hide ?? []) if (!cat.column(key)) errors.push(`map.hide: unknown column ${key}${cat.suggest(key, true)}`);
  }
  return { errors, warnings, membership: m };
}

// ---------- page copy ----------

/** The overlay as embedded in the page: without `joins.*.why` and `source.code` (no reasoning or paths in the HTML). */
export function pageOverlay(overlay: Overlay): Overlay {
  const out: Overlay = { ...overlay };
  if (overlay.source && "code" in overlay.source) {
    const { code: _code, ...rest } = overlay.source;
    out.source = rest;
  }
  if (overlay.joins) {
    out.joins = Object.fromEntries(Object.entries(overlay.joins).map(([k, spec]) => {
      if (!spec || spec.why === undefined) return [k, spec];
      const { why: _why, ...rest } = spec;
      return [k, rest];
    }));
  }
  return out;
}

// ---------- catch-all rejection rules ----------

export const CATCH_ALL_RULE = /^joinRules(?:\[\d+\] ".*" with to: null| with to: null together) reject/;

/** A pattern whose every segment is a bare `*` matches every column of every table. */
export function isCatchAll(pattern: string): boolean {
  return pattern.split(".").every((seg) => /^\*+$/.test(seg));
}

const HINT = 'reject specific columns in joins ("Table.column": null) or narrow the glob to the tables or columns that are wrong';

/**
 * Warns when `to: null` rules hide most script guesses. Per rule: it matches every column (`*.*`) or alone rejects
 * more than half. Together: all null rules reject more than half (reported once with the top rules).
 * Guesses are counted per guess; guesses on columns with a `joins` key or a declared FK are not counted.
 */
export function joinRuleWarnings(cat: Catalog, overlay: Overlay, analysis: Analysis, codeColumns: Set<string> = new Set()): string[] {
  const rules = overlay.joinRules ?? [];
  if (!rules.some((r) => r.to === null)) return [];
  const joinKeys = new Set(Object.keys(overlay.joins ?? {}).map((k) => cat.norm(k)));
  const fkColumn = (e: Entry, column: string) => e.table.foreignKeys.some((fk) => fk.columns.some((c) => cat.norm(c) === cat.norm(column)));
  const pool: ColumnKey[] = [];
  for (const j of analysis.joins) {
    if (j.rule === "fk" || j.evidence.includes("code") || codeColumns.has(cat.norm(j.from))) continue;
    const hit = cat.column(j.from);
    if (hit?.entry.table.kind !== "table" || fkColumn(hit.entry, hit.column)) continue;
    const ref = `${hit.entry.key}.${hit.column}`;
    if (!joinKeys.has(cat.norm(ref))) pool.push(ref);
  }
  const rejected = rules.map(() => 0);
  for (const ref of pool) {
    const i = rules.findIndex((r) => ruleMatch(r.match, ref, cat.schema.caseSensitive));
    if (rules[i]?.to === null) rejected[i] = itemAt(rejected, i) + 1;
  }
  const warnings: string[] = [];
  const flagged = new Set<number>();
  rules.forEach((rule, i) => {
    if (rule.to !== null) return;
    const n = itemAt(rejected, i);
    const catchAll = isCatchAll(rule.match);
    if (!catchAll && !(n > 0 && n * 2 > pool.length)) return;
    flagged.add(i);
    warnings.push(`joinRules[${i}] "${rule.match}" with to: null rejects ${n} of ${pool.length} script join guesses${catchAll ? " (it matches every column)" : ""}, so most inferred references are hidden; ${HINT}`);
  });
  const total = rejected.reduce((a, b) => a + b, 0);
  const contributors = rules.map((rule, i) => ({ i, match: rule.match, n: itemAt(rejected, i) })).filter((c) => c.n > 0);
  if (total * 2 > pool.length && contributors.length > 1 && !contributors.every((c) => flagged.has(c.i))) {
    const top = contributors.sort((a, b) => b.n - a.n || a.i - b.i).slice(0, 5).map((c) => `"${c.match}" ${c.n}`);
    const more = contributors.length > 5 ? `, ${contributors.length - 5} more rules` : "";
    warnings.push(`joinRules with to: null together reject ${total} of ${pool.length} script join guesses (${contributors.length} rules; top: ${top.join(", ")}${more}), so most inferred references are hidden; ${HINT}`);
  }
  return warnings;
}

/** Decisions present in the previous build's overlay but missing now, for objects that still exist in the schema. */
export function removedDecisions(cat: Catalog, previous: Overlay, current: Overlay): string[] {
  const out: string[] = [];
  const n = (s: string) => cat.norm(s);
  const keys = (r: Record<string, unknown> | undefined) => new Set(Object.keys(r ?? {}).map(n));
  const existsTable = (name: string) => (isGlob(name) ? cat.entries.some((e) => globMatch(name, e.key, cat.schema.caseSensitive)) : !!cat.table(name));
  const nowTables = keys(current.tables);
  for (const [k, text] of Object.entries(previous.tables ?? {})) if (text && cat.table(k) && !nowTables.has(n(k))) out.push(`description of ${cat.canonTable(k)}`);
  const nowNotes = keys(current.notes);
  for (const [k, text] of Object.entries(previous.notes ?? {})) if (text && cat.column(k) && !nowNotes.has(n(k))) out.push(`note on ${cat.canonColumn(k)}`);
  const nowJoins = keys(current.joins);
  for (const [k, spec] of Object.entries(previous.joins ?? {})) {
    if (!cat.column(k) || nowJoins.has(n(k))) continue;
    if (spec && !spec.to.some((ref) => cat.column(ref))) continue; // every target left the schema: pruned, not lost
    out.push(spec === null ? `join rejection ${cat.canonColumn(k)}: null` : `join ${cat.canonColumn(k)} -> ${spec.to.join(", ")}`);
  }
  const rule = (r: { match: string; to: string | null }) => `${n(r.match)}=>${r.to === null ? "null" : n(r.to)}`;
  const nowRules = new Set((current.joinRules ?? []).map(rule));
  for (const r of previous.joinRules ?? []) {
    const live = cat.entries.some((e) => [...e.columns.values()].some((c) => ruleMatch(r.match, `${e.key}.${c}`, cat.schema.caseSensitive)));
    if (live && !nowRules.has(rule(r)) && (r.to === null || cat.column(r.to))) out.push(`joinRule "${r.match}" -> ${r.to ?? "null"}`);
  }
  const nowAreas = new Map(Object.entries(current.areas ?? {}).map(([a, list]) => [a.toLowerCase(), list]));
  for (const [area, list] of Object.entries(previous.areas ?? {})) {
    const existing = list.filter(existsTable);
    if (!existing.length) continue;
    const now = nowAreas.get(area.toLowerCase());
    if (!now) out.push(`area ${area} (removed or renamed; had ${existing.length} existing tables)`);
    else if (!now.length) out.push(`area ${area} (emptied; had ${existing.length} existing tables)`);
  }
  for (const field of ["temporary", "exclude"] as const) {
    const now = new Set((current[field] ?? []).map(n));
    for (const item of previous[field] ?? []) if (existsTable(item) && !now.has(n(item))) out.push(`${field} "${item}"`);
  }
  const prevRows = previous.map?.rows ?? [];
  const prevMap = prevRows.flat().filter((t) => cat.table(t));
  const nowMap = new Set((current.map?.rows ?? []).flat().map(n));
  if (prevMap.length && !nowMap.size) out.push(`map rows (${prevRows.length} rows removed)`);
  else for (const t of prevMap) if (!nowMap.has(n(t))) out.push(`map node ${cat.canonTable(t)}`);
  return out;
}

// ---------- canonical case ----------

/** Rewrites every name to catalog case. Unknown names are left for validation or pruning. */
export function canonicalize(cat: Catalog, overlay: Overlay): { overlay: Overlay; changed: string[] } {
  const changed: string[] = [];
  const t = (name: string) => { if (isGlob(name)) return name; const c = cat.canonTable(name); if (c && c !== name) changed.push(`${name} -> ${c}`); return c ?? name; };
  const c = (ref: string) => { const v = cat.canonColumn(ref); if (v && v !== ref) changed.push(`${ref} -> ${v}`); return v ?? ref; };
  const rec = <V>(r: Record<string, V>, key: (k: string) => string, val: (v: V) => V = (v) => v) => Object.fromEntries(Object.entries(r).map(([k, v]) => [key(k), val(v)]));
  const out: Overlay = { ...overlay };
  if (overlay.exclude) out.exclude = overlay.exclude.map(t);
  if (overlay.temporary) out.temporary = overlay.temporary.map(t);
  out.areas = Object.fromEntries(Object.entries(overlay.areas).map(([a, list]) => [a, list.map(t)]));
  if (overlay.tables) out.tables = rec(overlay.tables, t);
  if (overlay.notes) out.notes = rec(overlay.notes, c);
  if (overlay.joinRules) out.joinRules = overlay.joinRules.map((r) => ({ match: r.match, to: r.to === null ? null : c(r.to) }));
  if (overlay.joins) out.joins = rec<JoinSpec>(overlay.joins, c, (spec) => {
    if (!spec) return spec;
    const from = spec.by;
    const next: Exclude<JoinSpec, null> = { to: spec.to.map(c) };
    if (from !== undefined) next.by = from;
    if (spec.when !== undefined) next.when = typeof spec.when === "string" ? spec.when : rec(spec.when, c);
    if (spec.with !== undefined) next.with = spec.with;
    if (spec.why !== undefined) next.why = spec.why;
    return next;
  });
  for (const [key, spec] of Object.entries(out.joins ?? {})) {
    if (!spec?.by) continue;
    const hit = cat.column(key);
    const by = hit?.entry.columns.get(cat.norm(spec.by));
    if (by && by !== spec.by) { changed.push(`${key} by ${spec.by} -> ${by}`); spec.by = by; }
  }
  if (overlay.map) {
    out.map = { rows: overlay.map.rows.map((row) => row.map(t)) };
    if (overlay.map.labels) out.map.labels = rec(overlay.map.labels, c);
    if (overlay.map.hide) out.map.hide = overlay.map.hide.map(c);
  }
  return { overlay: out, changed };
}

// ---------- draft ----------

export function draftOverlay(
  schema: Schema,
  proposals: Analysis,
  analysis: Analysis,
  opts: { title: string; source: Overlay["source"] },
): Overlay {
  const cat = new Catalog(schema);
  const temporary = [...new Set(proposals.temporary.map((t) => t.pattern))];
  const temp = new Set(proposals.temporary.flatMap((t) => t.tables.map((n) => cat.canonTable(n) ?? n)));
  const assigned = new Set<TableKey>();
  const areas: Record<string, string[]> = {};
  for (const area of analysis.areas) {
    if ([VIEWS_AREA, TEMPORARY_AREA].includes(area.name)) continue;
    const list = area.tables.map((t) => cat.canonTable(t.name)).filter((k): k is TableKey => !!k && !temp.has(k) && !assigned.has(k) && cat.known(k).table.kind === "table");
    for (const k of list) assigned.add(k);
    if (list.length) areas[area.name] = [...(areas[area.name] ?? []), ...list];
  }
  const rest = cat.entries.filter((e) => e.table.kind === "table" && !temp.has(e.key) && !assigned.has(e.key)).map((e) => e.key).sort();
  if (rest.length) areas[OTHER_AREA] = [...(areas[OTHER_AREA] ?? []), ...rest];
  const tables: Record<TableKey, string> = {};
  for (const [key, text] of Object.entries(analysis.linkDescriptions)) {
    const k = cat.canonTable(key);
    if (k && assigned.has(k)) tables[k] = text;
  }
  const overlay: Overlay = { version: 1, title: opts.title, source: opts.source, include: { views: true }, areas };
  if (temporary.length) overlay.temporary = temporary;
  if (Object.keys(tables).length) overlay.tables = tables;
  const rows = analysis.mapRows.map((row) => row.map((n) => cat.canonTable(n)).filter((k): k is TableKey => !!k && !temp.has(k))).filter((row) => row.length);
  if (rows.length) overlay.map = { rows };
  return overlay;
}

// ---------- refresh ----------

export interface RefreshResult {
  overlay: Overlay;
  changes: string[];
  appended: { table: TableKey; area: string; tier: Tier }[];
  addedTemporary: { pattern: string; tables: TableKey[] }[];
  broken: string[];
}

function tierOf(analysis: Analysis, key: TableKey, cat: Catalog): { area?: string; tier: Tier } {
  for (const a of analysis.areas) for (const t of a.tables) if (cat.norm(t.name) === cat.norm(key)) return { area: a.name, tier: t.tier };
  return { tier: "low" };
}

export function refreshOverlay(cat: Catalog, input: Overlay, analysis: Analysis): RefreshResult {
  const changes: string[] = [], broken: string[] = [];
  const o: Overlay = structuredClone(input);
  const keepTable = (name: string) => isGlob(name) || !!cat.table(name);
  const keepColumn = (ref: string) => !!cat.column(ref);
  const pruneList = (field: string, list: string[]) => {
    const kept = list.filter((n) => keepTable(n));
    for (const n of list) if (!keepTable(n)) changes.push(`removed ${n} from ${field} (table no longer exists)`);
    return kept;
  };
  if (o.exclude) o.exclude = pruneList("exclude", o.exclude);
  if (o.temporary) o.temporary = pruneList("temporary", o.temporary);
  for (const [area, list] of Object.entries(o.areas)) {
    const kept = pruneList(`areas.${area}`, list);
    if (!kept.length && list.length) { delete o.areas[area]; changes.push(`removed area ${area} (emptied by pruning)`); }
    else o.areas[area] = kept;
  }
  if (o.tables) for (const key of Object.keys(o.tables)) if (!cat.table(key)) { delete o.tables[key]; changes.push(`removed description of ${key} (table no longer exists)`); }
  if (o.notes) for (const key of Object.keys(o.notes)) if (!keepColumn(key)) { delete o.notes[key]; changes.push(`removed note ${key} (column no longer exists)`); }
  if (o.joins) for (const [key, spec] of Object.entries(o.joins)) {
    const from = cat.column(key)?.entry;
    if (!from) { delete o.joins[key]; changes.push(`removed join ${key} (column no longer exists)`); continue; }
    if (!spec) continue;
    if (spec.with && spec.to.length === 1) {
      const target = cat.column(itemAt(spec.to, 0))?.entry;
      for (const [f, t] of Object.entries(spec.with)) if (!from.columns.has(cat.norm(f)) || (target && !target.columns.has(cat.norm(t)))) {
        delete spec.with[f];
        changes.push(`removed companion ${f} -> ${t} from join ${key} (column no longer exists)`);
        broken.push(`join ${key}: companion ${f} -> ${t} no longer exists`);
      }
      if (!Object.keys(spec.with).length) delete spec.with;
    }
    const gone = spec.to.filter((t) => !keepColumn(t));
    if (!gone.length) continue;
    spec.to = spec.to.filter(keepColumn);
    if (spec.when && typeof spec.when === "object") for (const g of gone) delete spec.when[g];
    broken.push(`join ${key}: target ${gone.join(", ")} no longer exists`);
    if (!spec.to.length) { delete o.joins[key]; changes.push(`removed join ${key} (all targets gone)`); }
    else {
      changes.push(`removed vanished target ${gone.join(", ")} from join ${key}`);
      if (typeof spec.when === "string" && spec.to.length !== 1) delete spec.when;
    }
  }
  if (o.joinRules) o.joinRules = o.joinRules.filter((r, i) => {
    if (r.to === null || keepColumn(r.to)) return true;
    changes.push(`removed joinRules[${i}] "${r.match}" (target ${r.to} no longer exists)`);
    broken.push(`joinRule "${r.match}": target ${r.to} no longer exists`);
    return false;
  });
  if (o.map) {
    o.map.rows = o.map.rows.map((row, r) => {
      const kept = row.filter((n) => cat.table(n));
      if (kept.length !== row.length) {
        const lost = row.filter((n) => !cat.table(n));
        changes.push(`removed ${lost.join(", ")} from map.rows[${r}]`);
        broken.push(`map row ${r + 1} lost ${lost.join(", ")}`);
      }
      return kept;
    }).filter((row) => row.length);
    if (o.map.labels) for (const k of Object.keys(o.map.labels)) if (!keepColumn(k)) { delete o.map.labels[k]; changes.push(`removed map label ${k}`); }
    if (o.map.hide) o.map.hide = o.map.hide.filter((k) => { const ok = keepColumn(k); if (!ok) changes.push(`removed map.hide ${k}`); return ok; });
  }

  // Place tables nobody assigned yet: temporary proposals first, then areas.
  const appended: RefreshResult["appended"] = [];
  const addedTemporary: RefreshResult["addedTemporary"] = [];
  let m = membership(cat, o);
  for (const proposal of analysis.temporary) {
    const hits = proposal.tables.map((n) => cat.canonTable(n)).filter((k): k is TableKey => !!k && m.unassigned.includes(k));
    if (!hits.length) continue;
    const pattern = proposal.pattern;
    if (!(o.temporary ?? []).includes(pattern)) {
      o.temporary = [...(o.temporary ?? []), pattern];
      addedTemporary.push({ pattern, tables: hits });
      changes.push(`added temporary pattern "${pattern}" for ${hits.join(", ")}`);
    }
  }
  m = membership(cat, o);
  const neighbours = (key: TableKey): TableKey[][] => {
    const proposed = tierOf(analysis, key, cat).area;
    const family = proposed ? (analysis.areas.find((a) => a.name === proposed)?.tables.map((t) => t.name) ?? []) : [];
    const joined: TableKey[] = [];
    const k = cat.norm(key);
    for (const j of analysis.joins) {
      const fromT = j.from.slice(0, j.from.lastIndexOf("."));
      for (const to of j.to) {
        const toT = to.slice(0, to.lastIndexOf("."));
        if (cat.norm(fromT) === k) joined.push(toT);
        else if (cat.norm(toT) === k) joined.push(fromT);
      }
    }
    for (const e of cat.entries) for (const fk of e.table.foreignKeys) {
      if (cat.norm(e.key) === k) joined.push(fk.table);
      else if (cat.norm(fk.table) === k) joined.push(e.key);
    }
    return [family, joined];
  };
  for (const key of m.unassigned) {
    let area: string | undefined;
    for (const group of neighbours(key)) {
      const votes = new Map<string, number>();
      for (const n of group) {
        const canon = cat.canonTable(n);
        const a = canon && canon !== key ? m.areaOf.get(canon) : undefined;
        if (a) votes.set(a, (votes.get(a) ?? 0) + 1);
      }
      const order = Object.keys(o.areas);
      const best = [...votes].sort((x, y) => y[1] - x[1] || order.indexOf(x[0]) - order.indexOf(y[0]))[0];
      if (best) { area = best[0]; break; }
    }
    area ??= OTHER_AREA;
    o.areas[area] = [...(o.areas[area] ?? []), key];
    const { tier } = tierOf(analysis, key, cat);
    appended.push({ table: key, area, tier });
    changes.push(`appended ${key} to area ${area} (${tier})`);
    const link = Object.entries(analysis.linkDescriptions).find(([k]) => cat.norm(k) === cat.norm(key));
    if (link && !o.tables?.[key]) { o.tables = { ...(o.tables ?? {}), [key]: link[1] }; changes.push(`drafted description for ${key}`); }
  }
  return { overlay: o, changes, appended, addedTemporary, broken };
}

// ---------- file format ----------

/** Pretty JSON: canonical top-level order, short objects inline, string arrays packed into lines, for readable diffs and edits. */
export function formatOverlay(overlay: Overlay): string {
  const ordered = Object.fromEntries(topKeys.filter((k) => overlay[k] !== undefined).map((k) => [k, overlay[k]]));
  const write = (v: unknown, indent: string): string => {
    if (Array.isArray(v)) {
      if (!v.length) return "[]";
      const inline = `[${v.map((x) => write(x, "")).join(", ")}]`;
      const primitive = v.every((x) => x === null || typeof x !== "object");
      if ((primitive || v.every(Array.isArray)) && inline.length + indent.length <= 120) return inline;
      if (primitive) {
        const lines: string[] = [];
        let line = "";
        for (const item of v.map((x) => JSON.stringify(x))) {
          if (line && indent.length + 2 + line.length + item.length + 2 > 120) { lines.push(line); line = ""; }
          line += (line ? ", " : "") + item;
        }
        lines.push(line);
        return `[\n${lines.map((l, i) => `${indent}  ${l}${i < lines.length - 1 ? "," : ""}`).join("\n")}\n${indent}]`;
      }
      return `[\n${v.map((x) => `${indent}  ${write(x, `${indent}  `)}`).join(",\n")}\n${indent}]`;
    }
    if (v && typeof v === "object") {
      const entries = Object.entries(v).filter(([, x]) => x !== undefined);
      if (!entries.length) return "{}";
      const inline = `{${entries.map(([k, x]) => `${JSON.stringify(k)}: ${write(x, "")}`).join(", ")}}`;
      if (indent.length >= 2 && inline.length + indent.length <= 120 && !inline.includes("\n")) return inline;
      return `{\n${entries.map(([k, x]) => `${indent}  ${JSON.stringify(k)}: ${write(x, `${indent}  `)}`).join(",\n")}\n${indent}}`;
    }
    return JSON.stringify(v);
  };
  return `${write(ordered, "")}\n`;
}
