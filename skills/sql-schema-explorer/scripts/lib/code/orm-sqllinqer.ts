// ORM evidence from C# models with SqlLinqer attributes.
// Pure text analysis, zero deps. Returns raw SQL table/column names; the scanner resolves them to catalog case.
//
// SqlLinqer semantics (confirmed from SqlLinqer 2.0.0 source and 4.0.0-rc.5 XML docs):
// - table = [SqlTable(name, schema)] else class name; columns = settable instance members incl. inherited ones
//   (derived overrides win) except [SqlIgnore] and relationship members; SQL name = [SqlColumn(name)] else member name.
// - relationship and condition arguments are CLR member names (nameof(A.B) -> B, resolved on the target class);
//   string-table many-to-many overloads and Sql*ColumnConstant conditions take SQL column names.
// - [SqlOneToOne(fk[, key])]: current.fk -> T.key | [SqlOneToMany([key,] fk)]: T.fk -> current.key
//   [SqlManyToMany(J, left, right)]: J.left -> current.PK (join 0), J.right -> T.PK (join 1) | BiDirectional: both link columns to both keys.
// - conditions pick a join by their last argument (default 0); TwoColumn adds a composite companion;
//   constants are discriminators only under the design rule, else join filters.

import { getOrAdd, lastPart } from "../lookup.ts";

export type Site = { path: string; line: number };
export type OrmTable = { cls: string; table: string; schema?: string; columns: Record<string, string>; pk?: string };
export type OrmJoin = { from: [string, string][]; to: [string, string][]; site: Site };
export type OrmDiscriminator = { column: [string, string]; values: string[]; site: Site };
export type OrmResult = { tables: OrmTable[]; joins: OrmJoin[]; discriminators: OrmDiscriminator[]; docs: Record<string, string> };

type Attr = { name: string; args: string[] };
type Member = { name: string; type: string; attrs: Attr[]; settable: boolean; isStatic: boolean; line: number };
type Cls = { name: string; base: string | null; attrs: Attr[]; members: Member[]; path: string; line: number; doc?: string };
type Model = { cls: string; table: string; schema?: string; cols: Map<string, { sql: string; pk: boolean }>; rels: Member[]; mapped: boolean };

const RELATIONSHIP = /^Sql(OneToOne|OneToMany|ManyToMany|BiDirectionalManyToMany)$/;
const COLLECTION = /^(?:[\w.]*\.)?(?:List|IList|IEnumerable|ICollection|IReadOnlyList|IReadOnlyCollection|HashSet|ISet|Collection)<\s*([\w.]+)\s*>$/;

/** Blank comments and string contents' comment-like text without moving offsets. */
function stripComments(s: string): string {
  let out = "", i = 0;
  while (i < s.length) {
    const c = s[i], n = s[i + 1];
    if (c === "/" && n === "/") { const e = s.indexOf("\n", i); const end = e < 0 ? s.length : e; out += " ".repeat(end - i); i = end; continue; }
    if (c === "/" && n === "*") { const e = s.indexOf("*/", i + 2); const end = e < 0 ? s.length : e + 2; out += s.slice(i, end).replace(/[^\n]/g, " "); i = end; continue; }
    if (c === '"' || (c === "@" && n === '"')) {
      const verbatim = c === "@", start = i;
      i += verbatim ? 2 : 1;
      while (i < s.length) {
        if (verbatim && s[i] === '"' && s[i + 1] === '"') { i += 2; continue; }
        if (!verbatim && s[i] === "\\") { i += 2; continue; }
        if (s[i] === '"' || (!verbatim && s[i] === "\n")) { i++; break; }
        i++;
      }
      out += s.slice(start, i);
      continue;
    }
    if (c === "'" ) { const m = s.slice(i).match(/^'(?:\\.|[^'\\])'/); if (m) { out += m[0]; i += m[0].length; continue; } }
    out += c; i++;
  }
  return out;
}
function matchBrace(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || (c === "@" && s[i + 1] === '"')) {
      const verbatim = c === "@";
      i += verbatim ? 2 : 1;
      while (i < s.length && !(s[i] === '"' && !(verbatim && s[i + 1] === '"'))) { if (!verbatim && s[i] === "\\") i++; else if (verbatim && s[i] === '"') i++; i++; }
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return s.length - 1;
}
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "", str = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (str) { cur += c; if (c === "\\") cur += s[++i] ?? ""; else if (c === '"') str = false; continue; }
    if (c === '"') { str = true; cur += c; continue; }
    if ("([<{".includes(c)) depth++;
    if (")]>}".includes(c)) depth--;
    if (c === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
const ATTR_BLOCK = String.raw`(?:\[[^\[\]]*(?:\[[^\[\]]*\][^\[\]]*)*\]\s*)*`;
function parseAttrs(block: string): Attr[] {
  const attrs: Attr[] = [];
  for (const [, list = ""] of block.matchAll(/\[((?:[^[\]"]|"(?:[^"\\]|\\.)*")*)\]/g))
    for (const part of splitTop(list.replace(/^\s*\w+\s*:\s*(?=\w)/, ""))) {
      const [, name, args] = part.match(/^([\w.]+)\s*(?:\(([\s\S]*)\))?$/) ?? [];
      if (name) attrs.push({ name: lastPart(name).replace(/Attribute$/, ""), args: args ? splitTop(args) : [] });
    }
  return attrs;
}
const lineAt = (text: string, index: number) => { let n = 1; for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++; return n; };
const named = (args: string[], key: string) => args.find((a) => new RegExp(`^${key}\\s*=`).test(a))?.replace(/^\w+\s*=\s*/, "");
const positional = (args: string[]) => args.filter((a) => !/^\w+\s*=(?!=)/.test(a));

export function extractSqlLinqer(files: { path: string; text: string }[]): OrmResult {
  const classes = new Map<string, Cls>();
  const consts = new Map<string, string>(); // "Type.Name" -> value

  for (const file of files) {
    const raw = file.text.replace(/^\uFEFF/, "");
    const src = stripComments(raw);
    for (const m of src.matchAll(/\b(?:class|struct)\s+(\w+)[^{;]*\{/g)) {
      const open = m.index + m[0].length - 1, body = src.slice(open + 1, matchBrace(src, open));
      for (const [, name, literal = ""] of body.matchAll(/\bconst\s+[\w.]+\s+(\w+)\s*=\s*(@?"(?:[^"\\]|\\.)*"|-?\d+|true|false)\s*;/g)) consts.set(`${m[1]}.${name}`, literal.replace(/^@?"|"$/g, ""));
    }
    for (const [, type, items = ""] of src.matchAll(/\benum\s+(\w+)\s*(?::\s*\w+\s*)?\{([^}]*)\}/g)) {
      let n = -1;
      for (const item of items.split(",").map((x) => x.replace(/\[[^\]]*\]/g, "").trim()).filter(Boolean)) {
        const [k, v] = item.split("=").map((x) => x.trim());
        n = v !== undefined && /^-?\d+$/.test(v) ? Number(v) : n + 1;
        consts.set(`${type}.${k}`, String(n));
      }
    }

    const classRe = new RegExp(String.raw`(${ATTR_BLOCK})(?:(?:public|internal|private|protected)\s+)?(?:(?:abstract|sealed|partial|static)\s+)*class\s+(\w+)(?:<[^>{]*>)?([^{;]*)\{`, "g");
    for (const m of src.matchAll(classRe)) {
      const [, attrBlock = "", name = "", heritage = ""] = m;
      const baseClass = heritage.match(/^\s*:\s*([\w.]+)/)?.[1];
      const start = m.index + attrBlock.length; // the declaration itself, after its attributes
      const open = m.index + m[0].length - 1, close = matchBrace(src, open);
      // Keep accessor blocks; blank other nested blocks (method bodies, nested types) without moving offsets.
      const body = src.slice(open + 1, close);
      let flat = "";
      for (let i = 0; i < body.length; i++) {
        if (body[i] !== "{") { flat += body[i]; continue; }
        const end = matchBrace(body, i), inner = body.slice(i, end + 1);
        flat += /^\{\s*(?:(?:public|private|protected|internal)?\s*(?:get|set|init)\s*;\s*)+\}$/.test(inner)
          ? inner
          : `{${inner.slice(1, -1).replace(/\b(?:get|set|init)\b|[^\n]/g, (t) => (t.length > 1 ? t : " ")).replace(/[{}]/g, " ")}}`;
        i = end;
      }
      const members: Member[] = [];
      const memberRe = new RegExp(String.raw`(${ATTR_BLOCK})(public|protected|internal)\s+((?:(?:virtual|override|new|static|readonly|required|abstract|const)\s+)*)([\w.]+(?:<[^;{}=()]*?>)?(?:\[\])?\??)\s+(\w+)\s*(\{[^{}]*\}|;|=>|=[^;>][^;]*;)`, "g");
      for (const p of flat.matchAll(memberRe)) {
        const [, memberAttrs = "", , mods = "", type = "", memberName = "", acc = ""] = p;
        // SqlLinqer keeps members with both accessors or a compiler backing field (auto-properties, incl. get-only); not expression bodies.
        const settable = acc.startsWith("{") ? /\bget\s*;/.test(acc) || (/\bget\b/.test(acc) && /\b(?:set|init)\b/.test(acc)) : acc !== "=>";
        members.push({ name: memberName, type, attrs: parseAttrs(memberAttrs), settable, isStatic: /static|const/.test(mods), line: lineAt(raw, open + 1 + p.index + memberAttrs.length) });
      }
      const before = raw.slice(Math.max(0, m.index - 2000), start);
      const doc = before.match(/((?:^[ \t]*\/\/\/.*\n)+)\s*(?:\[[^\n]*\]\s*)*$/m)?.[1];
      const summary = doc?.replace(/^[ \t]*\/\/\/ ?/gm, "").match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      if (!classes.has(name)) classes.set(name, { name, base: baseClass ? lastPart(baseClass) : null, attrs: parseAttrs(attrBlock), members, path: file.path, line: lineAt(raw, start), doc: summary || undefined });
    }
  }

  const value = (arg: string | undefined): string => {
    if (arg === undefined) return "";
    const text = arg.trim();
    const literal = text.match(/^@?"((?:[^"\\]|\\.)*)"$/)?.[1];
    if (literal !== undefined) return literal;
    const symbol = text.match(/^(?:nameof|typeof)\(\s*([\w.]+)\s*\)$/)?.[1];
    if (symbol) return lastPart(symbol);
    const name = text.match(/^\(\s*\w+\s*\)\s*([\w.]+)$/)?.[1] ?? text; // (Type)Name
    if (/^[\w.]+$/.test(name) && name.includes(".")) return consts.get(name.split(".").slice(-2).join(".")) ?? name;
    return name;
  };

  // --- SqlLinqer models ---
  const cache = new Map<string, Model | null>();
  const model = (name: string, seen = new Set<string>()): Model | null => {
    const known = cache.get(name);
    if (known !== undefined) return known;
    const c = classes.get(name);
    if (!c || seen.has(name)) return null;
    seen.add(name);
    const base = c.base ? model(c.base, seen) : null;
    const tableAttr = c.attrs.find((a) => a.name === "SqlTable");
    const cols = new Map(base?.cols ?? []);
    const rels = (base?.rels ?? []).filter((r) => !c.members.some((m) => m.name === r.name));
    for (const m of c.members) {
      if (m.isStatic) continue;
      if (m.attrs.some((a) => a.name === "SqlIgnore")) { cols.delete(m.name); continue; }
      if (m.attrs.some((a) => RELATIONSHIP.test(a.name))) { cols.delete(m.name); rels.push(m); continue; }
      if (!m.settable) continue;
      const sc = m.attrs.find((a) => a.name === "SqlColumn");
      const inherited = cols.get(m.name);
      cols.set(m.name, { sql: sc ? value(sc.args[0]) : inherited?.sql ?? m.name, pk: m.attrs.some((a) => a.name === "SqlPrimaryKey") || (inherited?.pk ?? false) });
    }
    const md: Model = {
      cls: name, cols, rels, mapped: !!tableAttr || !!base?.mapped,
      table: tableAttr ? value(tableAttr.args[0]) : name,
      schema: tableAttr?.args[1] ? value(named(tableAttr.args, "schema") ?? tableAttr.args[1]) || undefined : undefined,
    };
    cache.set(name, md);
    return md;
  };
  const itemType = (t: string) => lastPart((t.match(COLLECTION)?.[1] ?? t.replace(/\[\]$/, "")).replace(/\?$/, ""));
  const col = (md: Model, member: string | undefined) => (member === undefined ? null : md.cols.get(member)?.sql ?? null);
  const sqlCol = (md: Model, sql: string) => [...md.cols.values()].find((c) => c.sql.toLowerCase() === sql.toLowerCase())?.sql ?? sql;
  const pkOf = (md: Model) => [...md.cols.values()].find((c) => c.pk)?.sql ?? null;

  const tables = new Map<string, OrmTable>();
  const addTable = (md: Model) => {
    if (tables.has(md.cls)) return;
    const columns: Record<string, string> = {};
    for (const [member, c] of md.cols) columns[member] = c.sql;
    const t: OrmTable = { cls: md.cls, table: md.table, columns };
    if (md.schema) t.schema = md.schema;
    const pk = pkOf(md); if (pk) t.pk = pk;
    tables.set(md.cls, t);
  };
  type Step = { parent: Model; child: Model; from: [Model, string]; to: [Model, string] };
  type Pending = { join: OrmJoin; step: Step; consts: { side: Model; column: string; value: string }[] };
  const pending: Pending[] = [];
  for (const [name, c] of classes) {
    if (!c.attrs.some((a) => a.name === "SqlTable")) continue;
    const cur = model(name);
    if (!cur) continue;
    addTable(cur);
    for (const rel of cur.rels) {
      const owner = [...classes.values()].find((k) => k.members.includes(rel));
      const site: Site = { path: owner?.path ?? c.path, line: rel.line };
      const ra = rel.attrs.find((a) => RELATIONSHIP.test(a.name));
      if (!ra) continue;
      const args = ra.args.map(value);
      const steps: Step[] = [];
      if (ra.name === "SqlOneToOne") {
        const rt = model(itemType(rel.type)); if (!rt) continue;
        const fk = col(cur, args[0]), key = args[1] ? col(rt, args[1]) : pkOf(rt);
        if (fk && key) steps.push({ parent: cur, child: rt, from: [cur, fk], to: [rt, key] });
      } else if (ra.name === "SqlOneToMany") {
        const rt = model(itemType(rel.type)); if (!rt) continue;
        const [lk, jf] = args.length > 1 ? args : [null, args[0]];
        const key = lk ? col(cur, lk) : pkOf(cur), fk = col(rt, jf ?? undefined);
        if (fk && key) steps.push({ parent: cur, child: rt, from: [rt, fk], to: [cur, key] });
      } else {
        const child = model(itemType(rel.type)); if (!child) continue;
        let mid: Model | null, left: string | null, right: string | null;
        if (/^typeof\(/.test(ra.args[0]?.trim() ?? "")) { mid = model(args[0] ?? ""); left = mid && col(mid, args[1]); right = mid && col(mid, args[2]); }
        else {
          const [schema, table, l, r] = args.length >= 4 ? args : [undefined, ...args];
          if (!table || !l || !r) continue;
          mid = { cls: table, table, schema, cols: new Map([l, r].map((sql) => [sql, { sql, pk: false }])), rels: [], mapped: true };
          left = l; right = r;
        }
        const pc = pkOf(cur), pt = pkOf(child);
        if (!mid || !left || !right || !pc || !pt) continue;
        steps.push({ parent: cur, child: mid, from: [mid, left], to: [cur, pc] }, { parent: mid, child, from: [mid, right], to: [child, pt] });
        if (ra.name === "SqlBiDirectionalManyToMany") steps.push({ parent: mid, child: cur, from: [mid, right], to: [cur, pc] }, { parent: mid, child, from: [mid, left], to: [child, pt] });
      }
      for (const s of steps) { addTable(s.from[0]); addTable(s.to[0]); }
      const items: Pending[] = steps.map((step) => ({ step, consts: [], join: { from: [[step.from[0].table, step.from[1]]], to: [[step.to[0].table, step.to[1]]], site } }));
      for (const cond of rel.attrs.filter((a) => a.name.startsWith("SqlCondition"))) {
        const pos = positional(cond.args);
        const idx = Number(value(named(cond.args, "apply_to_idx") ?? pos[3] ?? "0")) || 0;
        const item = items[idx];
        if (!item) continue;
        const { step } = item;
        if (cond.name === "SqlConditionTwoColumn") {
          const l = col(step.parent, value(pos[0])), r = col(step.child, value(pos[1]));
          if (!l || !r) continue;
          // parent.l = child.r, oriented like the main pair (from side first).
          const [f, t] = step.from[0] === step.parent ? [l, r] : [r, l];
          item.join.from.push([step.from[0].table, f]);
          item.join.to.push([step.to[0].table, t]);
        } else if (/^SqlCondition(Parent|Child)(Column)?Constant$/.test(cond.name)) {
          const side = /Parent/.test(cond.name) ? step.parent : step.child;
          const column = /ColumnConstant/.test(cond.name) ? sqlCol(side, value(pos[0])) : col(side, value(pos[0]));
          if (column) item.consts.push({ side, column, value: value(pos[1]) });
        }
      }
      pending.push(...items);
    }
  }

  // Discriminator rule: FK side, non-boolean/numeric value, and either the polymorphic pair's
  // `by` column, or a type/kind column on an FK column that references two or more tables.
  const targetsOf = new Map<string, Set<string>>();
  for (const { step: { from: [model, fk], to: [target] } } of pending) getOrAdd(targetsOf, `${model.table}.${fk}`.toLowerCase(), () => new Set()).add(target.table.toLowerCase());
  const disc = new Map<string, OrmDiscriminator>();
  for (const p of pending) for (const c of p.consts) {
    const fromModel = p.step.from[0], fk = p.step.from[1];
    if (c.side !== fromModel || /^(true|false|-?\d+(\.\d+)?)$/i.test(c.value) || c.value === "") continue;
    const prefix = fk.match(/^(.+?)_?id$/i)?.[1]?.toLowerCase();
    const isBy = !!prefix && [`${prefix}_type`, `${prefix}type`].includes(c.column.toLowerCase());
    const many = (targetsOf.get(`${fromModel.table}.${fk}`.toLowerCase())?.size ?? 0) >= 2;
    if (!(isBy || (/type|kind/i.test(c.column) && many))) continue;
    const key = `${fromModel.table}.${c.column}`.toLowerCase();
    const d = getOrAdd(disc, key, (): OrmDiscriminator => ({ column: [fromModel.table, c.column], values: [], site: p.join.site }));
    if (!d.values.includes(c.value)) d.values.push(c.value);
  }

  const docs: Record<string, string> = {};
  for (const t of tables.values()) { const d = classes.get(t.cls)?.doc; if (d && !docs[t.table]) docs[t.table] = d; }
  for (const d of disc.values()) d.values.sort();
  return {
    tables: [...tables.values()].sort((a, b) => a.table.localeCompare(b.table) || a.cls.localeCompare(b.cls)),
    joins: pending.map((p) => p.join),
    discriminators: [...disc.values()].sort((a, b) => a.column.join(".").localeCompare(b.column.join("."))),
    docs,
  };
}
