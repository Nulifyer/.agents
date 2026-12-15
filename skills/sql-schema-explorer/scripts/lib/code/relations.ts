// Relationships that models, migrations, and query builders state, and their match against the catalog.
// Readers propose freely: only a proposal whose tables and columns all exist in the database becomes evidence.
import { getOrAdd, lastPart } from "../lookup.ts";
import { modelKey, squash } from "../names.ts";
import type { Catalog, Entry } from "../overlay.ts";
import type { ColumnKey, TableKey } from "../types.ts";

export interface CodeSite { path: string; line: number }
/** One source file. `text` has comments blanked, so offsets match `raw`. */
export interface Source { path: string; ext: string; raw: string; text: string; line(offset: number): number }

/** A model class or table variable. `table` is the name the code gives; without one, the class name is matched loosely. */
export interface ModelDef { name: string; /** A better guess at the table than the class name: `FaspProvider` for `Fasp::Provider`, or the name of its `DbSet`. */ hint?: string; table?: string; columns: Record<string, string> }
/** `from` and `to` are model or table names. Each entry of `columns` lists candidate names for one column, best first. */
export interface Relation { tool: string; from: string; columns: string[][]; to: string; refColumns?: string[][]; site: CodeSite }
/** One target of a polymorphic pair `<name>_id` and `<name>_type` in table `from`. */
export interface PolymorphicTarget { from: string; name: string; to: string }
/** The owner is a model or table name, or candidates for it, best first. */
type Side = [owner: string | string[], column: string];
/** Columns the code compares; the direction is unknown. */
export interface Comparison { tool: string; pairs: [Side, Side][]; site: CodeSite }

/** What one reader found. Model names are shared inside a reader only. */
export class Findings {
  readonly models = new Map<string, ModelDef>();
  readonly relations: Relation[] = [];
  readonly comparisons: Comparison[] = [];
  readonly polymorphic: PolymorphicTarget[] = [];
  readonly docs = new Map<string, string>();

  /** Adds or completes a model. */
  model(name: string, table?: string, columns: Record<string, string> = {}, hint?: string): void {
    const m = getOrAdd(this.models, name, (): ModelDef => ({ name, columns: {} }));
    if (table) m.table ??= table;
    if (hint && hint !== name) m.hint ??= hint;
    Object.assign(m.columns, columns);
  }
  /** A description from the comment above the class. */
  doc(name: string, text: string | undefined): void { if (text && !this.docs.has(name)) this.docs.set(name, text); }
  /** A foreign key: `columns` of `from` point at `to`, by default at its primary key. Incomplete input is ignored. */
  link(tool: string, src: Source, offset: number, from: string | undefined, columns: (string | string[] | undefined)[], to: string | undefined, refColumns?: (string | undefined)[]): void {
    const lists = columns.map((c) => [c ?? ""].flat().filter(Boolean).map(lastPart)); // `books.writer` as a key name
    if (!from || !to || !lists.length || lists.some((l) => !l.length)) return;
    const refs = refColumns?.flatMap((c) => (c ? [[lastPart(c)]] : []));
    this.relations.push({ tool, from, columns: lists, to, ...(refs?.length ? { refColumns: refs } : {}), site: { path: src.path, line: src.line(offset) } });
  }
  poly(from: string, name: string | undefined, to: string): void { if (name) this.polymorphic.push({ from, name, to }); }
  compare(tool: string, src: Source, offset: number, pairs: [Side, Side][]): void {
    if (pairs.length) this.comparisons.push({ tool, pairs, site: { path: src.path, line: src.line(offset) } });
  }
}
/** Reads every file of some languages. `hint` is a cheap test that a file is worth reading. */
export interface Reader { exts: string[]; hint: RegExp; comments: "c" | "hash" | "none"; read(files: Source[], out: Findings): void }

export interface MatchedRelation { from: ColumnKey[]; to: ColumnKey[]; site: CodeSite }
export interface Matched {
  relations: MatchedRelation[];
  comparisons: { pairs: [ColumnKey, ColumnKey][]; site: CodeSite }[];
  tables: { key: TableKey; model: string; doc?: string }[];
  /** Per tool: relationships stated and relationships found in the database. */
  tools: Record<string, { stated: number; matched: number }>;
  /** Per polymorphic column: tables that code lets it point at. */
  polymorphic: Record<ColumnKey, TableKey[]>;
  /** Both tables exist but a column was not found: worth a look. */
  unmatched: { text: string; site: CodeSite }[];
}

const TABLE_PREFIX = /^(?:tbl|tb|t)_?(?=[A-Z])|^(?:tbl|tb|t)_/;

/** Matches names from code to the catalog: exact, then by convention. A name that fits two tables matches none. */
class Names {
  private readonly tables: Entry[];
  private readonly loose = new Map<string, Entry[]>();
  private readonly found = new Map<string, Entry | undefined>();
  private readonly cat: Catalog;
  constructor(cat: Catalog) {
    this.cat = cat;
    this.tables = cat.entries.filter((e) => e.table.kind === "table");
    for (const e of this.tables) getOrAdd(this.loose, modelKey(e.table.name), () => []).push(e);
  }
  /** `exact`: the code gives the table name itself, so only the schema may be missing. */
  table(name: string, exact: boolean): Entry | undefined {
    const id = `${exact}|${name}`;
    if (!this.found.has(id)) this.found.set(id, this.lookUp(name, exact));
    return this.found.get(id);
  }
  private lookUp(name: string, exact: boolean): Entry | undefined {
    const { cat, tables } = this, bare = lastPart(name);
    const named = cat.table(name) ?? cat.table(bare) ?? only(tables.filter((e) => cat.norm(e.table.name) === cat.norm(bare)));
    if (named) return named.table.kind === "table" ? named : undefined;
    const key = modelKey(bare);
    if (exact || !key) return undefined;
    const same = this.loose.get(key);
    if (same) return only(same);
    // `tblBook` and `library_book` (Django) for the model `Book`.
    return key.length > 3 ? only(tables.filter((e) => modelKey(e.table.name.replace(TABLE_PREFIX, "")) === key || modelKey(e.table.name.replace(/^[A-Za-z0-9]+_/, "")) === key)) : undefined;
  }
  column(e: Entry, names: (string | undefined)[]): string | undefined {
    for (const name of names) {
      if (!name) continue;
      const hit = e.columns.get(this.cat.norm(name)) ?? only([...e.columns.values()].filter((c) => squash(c) === squash(name)));
      if (hit) return hit;
    }
    return undefined;
  }
}
const only = <T>(list: T[]): T | undefined => (list.length === 1 ? list[0] : undefined);
const complete = (list: (string | undefined)[]): list is string[] => list.length > 0 && list.every((c) => c !== undefined);

export function matchFindings(cat: Catalog, all: Findings[]): Matched {
  const names = new Names(cat);
  const out: Matched = { relations: [], comparisons: [], tables: [], tools: {}, polymorphic: {}, unmatched: [] };
  const tally = (tool: string) => (out.tools[tool] ??= { stated: 0, matched: 0 });
  const reported = new Set<string>();
  for (const f of all) {
    const side = (name: string) => {
      const model = f.models.get(name) ?? f.models.get(lastPart(name));
      const entry = model?.table ? names.table(model.table, true) : (model?.hint ? names.table(model.hint, false) : undefined) ?? names.table(model?.name ?? name, false);
      return entry && { entry, column: (list: string[]) => names.column(entry, list.flatMap((c) => [model?.columns[c], c])) };
    };
    const keyOf = (e: Entry, count: number): (string | undefined)[] => {
      const { primaryKey } = e.table;
      return primaryKey.length ? (primaryKey.length === count ? primaryKey : []) : count === 1 ? [names.column(e, ["id", `${e.table.name}_id`])] : [];
    };
    for (const m of f.models.values()) { const s = side(m.name); if (s) out.tables.push({ key: s.entry.key, model: m.name, doc: f.docs.get(m.name) }); }
    for (const r of f.relations) {
      const count = tally(r.tool);
      count.stated++;
      const from = side(r.from), to = side(r.to);
      if (!from || !to) continue;
      const columns = r.columns.map((c) => from.column(c)), targets = r.refColumns?.map((c) => to.column(c)) ?? keyOf(to.entry, columns.length);
      if (!complete(columns) || !complete(targets) || columns.length !== targets.length) {
        const text = `${from.entry.key} (${r.columns.map((c) => c[0]).join(", ")}) -> ${to.entry.key}${r.refColumns ? ` (${r.refColumns.map((c) => c[0]).join(", ")})` : ""}`;
        if (!reported.has(text)) out.unmatched.push({ text: `${r.tool}: ${text}`, site: r.site });
        reported.add(text);
        continue;
      }
      count.matched++;
      if (from.entry === to.entry && columns.join() === targets.join()) continue;
      out.relations.push({ from: columns.map((c) => `${from.entry.key}.${c}`), to: targets.map((c) => `${to.entry.key}.${c}`), site: r.site });
    }
    for (const p of f.polymorphic) {
      const from = side(p.from), to = side(p.to), column = from?.column([`${p.name}_id`]);
      if (!from || !to || !column) continue;
      const ref = `${from.entry.key}.${column}`;
      out.polymorphic[ref] = [...new Set([...(out.polymorphic[ref] ?? []), to.entry.key])];
    }
    const columnOf = (owner: string | string[], column: string): ColumnKey | undefined => {
      for (const name of [owner].flat()) { const s = side(name), hit = s?.column([column]); if (s && hit) return `${s.entry.key}.${hit}`; }
      return undefined;
    };
    for (const c of f.comparisons) {
      const pairs = c.pairs.flatMap(([[ownerA, columnA], [ownerB, columnB]]): [ColumnKey, ColumnKey][] => {
        const a = columnOf(ownerA, columnA), b = columnOf(ownerB, columnB);
        return a && b && a !== b ? [[a, b]] : [];
      });
      if (!pairs.length) continue; // most comparisons in code are not joins
      const count = tally(c.tool);
      count.stated++;
      count.matched++;
      out.comparisons.push({ pairs, site: c.site });
    }
  }
  return out;
}
