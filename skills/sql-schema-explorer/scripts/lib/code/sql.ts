// SQL join extraction shared by the code scanner and the DB-module parser.
// Finds equality pairs between table columns, grouped by ON/WHERE clause (composites), with aliases, derived tables,
// CTE chains, and one level of temp-table/table-variable lineage. Returns statements with alias-insensitive hashes.
import { itemAt, lastPart } from "../lookup.ts";
import type { ColumnKey, TableKey } from "../types.ts";

export interface SqlTable { key: TableKey; kind: "table" | "view"; columns: Map<string, string> }
/** Resolves a table name (any case, optional schema) and normalizes names to the catalog's case rule. */
export interface SqlCatalog { table(name: string): SqlTable | undefined; norm(s: string): string }

export interface SqlPair { a: ColumnKey; b: ColumnKey; group: number; via: "direct" | "temp" | "derived" | "cte" }
export interface SqlStatement {
  hash: string;
  /** 1-based line of the statement start in the input text. */
  line: number;
  pairs: SqlPair[];
  tables: TableKey[];
  literals: { column: ColumnKey; values: string[] }[];
}
export interface SqlParse {
  statements: SqlStatement[];
  /** Single-quoted literals that look like SQL (dynamic SQL), with their offset; callers parse them as extra units. */
  dynamic: { text: string; line: number }[];
  unresolvedTemp: number;
}

type Binding = { kind: "real"; table: SqlTable } | { kind: "set"; via: "temp" | "derived" | "cte"; tables: SqlTable[] } | { kind: "unknown"; name: string };

const NOT_ALIAS = new Set(["on", "where", "left", "right", "inner", "outer", "full", "join", "cross", "group", "order", "union", "select", "as", "with", "having", "set", "and", "or", "not", "values", "when", "then", "else", "end", "into", "from", "apply", "output", "pivot", "unpivot", "option", "for", "nolock", "go", "except", "intersect", "inserted", "deleted", "begin", "if", "while", "return", "declare", "exec", "execute", "insert", "update", "delete", "merge", "using", "top", "distinct", "is", "in", "exists", "case", "like", "between", "order", "by", "print", "raiserror", "commit", "rollback", "tablock", "holdlock", "readpast", "updlock", "rowlock", "index", "default", "null"]);
const SQLISH = /\b(select|join|update|insert|delete)\b[\s\S]*\b(from|join|set|into|where)\b/i;

const STRING_OR = (pattern: string) => new RegExp(`'(?:[^']|'')*'|${pattern}`, "gi");
// PostgreSQL casts and its stored form of IN lists. Both stay on one line, so line numbers do not move.
const CAST_TYPE = String.raw`::[ \t]*(?:character varying|double precision|(?:timestamp|time)(?:\(\d\))? with(?:out)? time zone|\w+)(?:\(\d+(?:, *\d+)?\))?(?:\[\])*`;
const CAST = STRING_OR(CAST_TYPE);
// (t.col)::text, the stored form of a cast column. A name before the parenthesis makes it a function call.
const CAST_COLUMN = new RegExp(String.raw`'(?:[^']|'')*'|(?<!\w)\([ \t]*([\w.]+)[ \t]*\)${CAST_TYPE}`, "gi");
const ANY_ARRAY = STRING_OR(String.raw`=[ \t]*ANY[ \t]*\([ \t]*\(?[ \t]*ARRAY\b`);
const JOIN_PAREN = STRING_OR(String.raw`\b(?:FROM|JOIN)\s*\((?!\s*(?:SELECT|WITH|VALUES|TABLE)\b)`);

/** Rewrites PostgreSQL and MySQL spellings to the plain form the tokenizer reads. String literals are left alone. */
function plain(sql: string): string {
  const keep = (replacement: string) => (m: string) => (m.startsWith("'") ? m : replacement);
  let out = sql;
  if (out.includes("::")) {
    for (let before = ""; before !== out; ) {
      before = out;
      out = out.replace(CAST_COLUMN, (m, column?: string) => (column === undefined ? m : ` ${column} `));
    }
    out = out.replace(CAST, keep(""));
  }
  if (/\bARRAY\b/i.test(out)) out = out.replace(ANY_ARRAY, keep(" IN ("));
  return unwrapJoins(out);
}

/** Blanks the parentheses of `FROM (a JOIN b ON ...)`, which MySQL stores around every join; derived tables keep theirs. */
function unwrapJoins(sql: string): string {
  const out = sql.split("");
  const opens: number[] = [];
  for (const m of sql.matchAll(JOIN_PAREN)) {
    if (m[0].startsWith("'")) continue;
    // FROM ((a JOIN b) JOIN c): take every leading parenthesis that does not open a derived table.
    for (let i = m.index + m[0].length - 1; i < sql.length && (sql[i] === "(" || /\s/.test(sql.charAt(i))); i++) {
      if (sql[i] === "(" && !/^\(\s*(?:SELECT|WITH|VALUES|TABLE)\b/i.test(sql.slice(i, i + 40))) opens.push(i);
    }
  }
  for (const open of new Set(opens)) {
    let depth = 0, quoted = false;
    for (let i = open; i < sql.length; i++) {
      if (sql[i] === "'") quoted = !quoted;
      else if (quoted) continue;
      else if (sql[i] === "(") depth++;
      else if (sql[i] === ")" && --depth === 0) { out[open] = " "; out[i] = " "; break; }
    }
  }
  return out.join("");
}

/** Blank out comments and drop brackets, backticks, and double quotes; newlines are kept, so line numbers match the input. */
function prepare(text: string): { clean: string; literals: { text: string; line: number }[] } {
  const out: string[] = [];
  const literals: { text: string; line: number }[] = [];
  let line = 1;
  let i = 0;
  const blank = (from: number, to: number) => { for (let k = from; k < to; k++) { const ch = text.charAt(k); if (ch === "\n") line++; out.push(ch === "\n" || ch === "\r" ? ch : " "); } };
  while (i < text.length) {
    const c = text.charAt(i), d = text[i + 1];
    if (c === "-" && d === "-") { const e = text.indexOf("\n", i); const end = e < 0 ? text.length : e; blank(i, end); i = end; }
    else if (c === "/" && d === "*") { const e = text.indexOf("*/", i + 2); const end = e < 0 ? text.length : e + 2; blank(i, end); i = end; }
    else if (c === "'") {
      let j = i + 1;
      while (j < text.length) { if (text[j] === "'") { if (text[j + 1] === "'") { j += 2; continue; } break; } j++; }
      const body = text.slice(i + 1, j);
      if (SQLISH.test(body)) literals.push({ text: body.replaceAll("''", "'"), line });
      for (let k = i; k <= j && k < text.length; k++) { if (text[k] === "\n") line++; out.push(text.charAt(k)); }
      i = j + 1;
    } else {
      if (c === "\n") line++;
      if (c !== "[" && c !== "]" && c !== '"' && c !== "`") out.push(c);
      i++;
    }
  }
  return { clean: plain(out.join("")), literals };
}
const LIT = `'(?:[^']|'')*'`;
const TOKEN = new RegExp([
  String.raw`(?<lc>\w+)\.(?<lcc>\w+)\s*=\s*(?<lcv>${LIT})`,
  String.raw`(?<li>\w+)\.(?<lic>\w+)\s+IN\s*\(\s*(?<liv>${LIT}(?:\s*,\s*${LIT})*)\s*\)`,
  String.raw`(?<rlv>${LIT})\s*=\s*(?<rl>\w+)\.(?<rlc>\w+)`,
  `(?<str>${LIT})`,
  // `writer IN (SELECT id FROM authors)`; the subquery itself is read by the tokens that follow.
  String.raw`(?:(?<ia>\w+)\.)?(?<iac>\w+)\s+(?:NOT\s+)?IN\s*(?=\(\s*SELECT\s+(?:DISTINCT\s+)?(?:\w+\.)?(?<isc>\w+)\s+FROM\s+(?<ist>\w+(?:\.\w+){0,2}))`,
  String.raw`\bUSING\s*\((?<us>\s*\w+(?:\s*,\s*\w+)*\s*)\)`,
  String.raw`(?:(?<ea0>\w+)\.)?(?<ea>[#@]?\w+)\.(?<eac>\w+)\s*=\s*(?:(?<eb0>\w+)\.)?(?<eb>[#@]?\w+)\.(?<ebc>\w+)`,
  String.raw`\b(?<dv>FROM|JOIN|APPLY)\s*\(`,
  String.raw`\bINSERT\s+(?<ins>[#@]\w+)`,
  String.raw`\b(?<bv>FROM|JOIN|UPDATE|INTO)\s+(?<bn>[#@]?\w+(?:\.\w+){0,2})(?=(?:\s+(?:AS\s+)?(?<ba>[A-Za-z_]\w*))?)`,
  String.raw`\bWITH\s+(?<cte>[A-Za-z_]\w*)\s*(?:\([^()]*\)\s*)?AS\s*\(`,
  String.raw`,\s*(?<cte2>[A-Za-z_]\w*)\s*(?:\([^()]*\)\s*)?AS\s*\(`,
  String.raw`,(?=\s*(?<cn>[#@]?\w+(?:\.\w+){0,2})(?:\s+(?:AS\s+)?(?<ca>[A-Za-z_]\w*))?)`,
  String.raw`\b(?<cl>ON|WHERE|HAVING)\b`,
  String.raw`\b(?<so>UNION|EXCEPT|INTERSECT)\b`,
  String.raw`\b(?<kw>SELECT|INSERT|DELETE|MERGE|DECLARE|SET|IF|ELSE|WHILE|BEGIN|END|RETURN|EXEC|EXECUTE|CREATE|ALTER|DROP|TRUNCATE|GO|PRINT|FETCH|OPEN|CLOSE|DEALLOCATE)\b`,
  `(?<semi>;)`,
  String.raw`(?<op>\()`,
  String.raw`(?<cp>\))(?=(?:\s*(?:AS\s+)?(?<cpa>[A-Za-z_]\w*))?)`,
].join("|"), "gi");

type TokenGroup = "lc" | "lcc" | "lcv" | "li" | "lic" | "liv" | "rlv" | "rl" | "rlc" | "str" | "ia" | "iac" | "isc" | "ist" | "us" | "ea0" | "ea" | "eac" | "eb0" | "eb" | "ebc" | "dv" | "ins" | "bv" | "bn" | "ba" | "cte" | "cte2" | "cn" | "ca" | "cl" | "so" | "kw" | "semi" | "op" | "cp" | "cpa";

const cleanLiteral = (s: string) => s.slice(1, -1).replaceAll("''", "'");
const goodValue = (v: string) => v.length > 0 && !/[+@]/.test(v) && v.trim() === v;

export function parseSql(text: string, cat: SqlCatalog): SqlParse {
  const { clean, literals: dynamic } = prepare(text);
  const starts: number[] = [0];
  for (let k = 0; k < clean.length; k++) if (clean.charCodeAt(k) === 10) starts.push(k + 1);
  const lineAt = (offset: number) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (itemAt(starts, mid) <= offset) lo = mid; else hi = mid - 1; } return lo + 1; };
  const statements: SqlStatement[] = [];
  const lineage = new Map<string, SqlTable[]>(); // #temp, @table -> tables that filled it (one level)
  const ctes = new Map<string, SqlTable[]>();
  let unresolvedTemp = 0;
  let depth = 0, groupSeq = 0, prevSetOp = false;
  const groupAt = new Map<number, number>();
  const frames: { depth: number; tables: SqlTable[]; cte?: string }[] = [];
  let fromDepth = -1;
  let inSet = false; // UPDATE ... SET assignments are not joins
  type Cur = { kind: string; offset: number; aliases: Map<string, Binding>; tables: Set<SqlTable>; joined: SqlTable[]; pairs: SqlPair[]; literals: SqlStatement["literals"]; sawSelect: boolean; sawBody: boolean; fill?: string };
  let cur: Cur | null = null;

  const finish = (end: number) => {
    if (!cur) return;
    const c = cur;
    cur = null;
    if (c.fill) {
      const real = [...c.tables].filter((t) => t.kind === "table");
      if (real.length) lineage.set(c.fill, [...new Set([...(lineage.get(c.fill) ?? []), ...real])]);
    }
    if (!c.pairs.length && !c.tables.size && !c.literals.length) return;
    let body = clean.slice(c.offset, end).toLowerCase();
    for (const [alias, b] of c.aliases) {
      const target = b.kind === "real" ? b.table.key.toLowerCase() : b.kind === "set" ? `${b.via}:${b.tables.map((t) => t.key).join("+").toLowerCase()}` : b.name;
      if (alias !== target) body = body.replace(new RegExp(`(?<![\\w#@])${alias.replace(/[#@]/g, "\\$&")}(?!\\w)`, "g"), target);
    }
    body = body.replace(/\bas\b/g, " ").replace(/\s+/g, " ").replace(/\s*([(),=.;])\s*/g, "$1").trim();
    statements.push({ hash: Bun.hash(body).toString(36), line: lineAt(c.offset), pairs: c.pairs, tables: [...c.tables].map((t) => t.key), literals: c.literals });
  };
  const start = (kind: string, offset: number): Cur => {
    finish(offset);
    const next: Cur = { kind, offset, aliases: new Map(), tables: new Set(), joined: [], pairs: [], literals: [], sawSelect: kind === "SELECT", sawBody: kind !== "WITH" };
    cur = next;
    groupAt.clear();
    fromDepth = -1;
    inSet = false;
    return next;
  };
  const inOpenWith = () => cur?.kind === "WITH" && !cur.sawBody;
  const ensure = (offset: number): Cur => cur ?? start("IMPLICIT", offset);
  const group = () => {
    for (let d = depth; d >= 0; d--) { const g = groupAt.get(d); if (g !== undefined) return g; }
    const g = ++groupSeq; groupAt.set(depth, g); return g;
  };

  const bindName = (name: string): Binding => {
    const lower = name.toLowerCase();
    if (/^[#@]/.test(name)) { const t = lineage.get(lower); return t ? { kind: "set", via: "temp", tables: t } : { kind: "unknown", name: lower }; }
    const cte = ctes.get(lower);
    if (cte) return { kind: "set", via: "cte", tables: cte };
    const t = cat.table(name) ?? cat.table(lastPart(name));
    return t ? { kind: "real", table: t } : { kind: "unknown", name: lower };
  };
  const bind = (c: Cur, name: string, alias: string | undefined) => {
    const b = bindName(name);
    const last = lastPart(name).toLowerCase();
    c.aliases.set(last, b);
    if (alias && !NOT_ALIAS.has(alias.toLowerCase())) c.aliases.set(alias.toLowerCase(), b);
    if (b.kind === "real") {
      c.tables.add(b.table);
      c.joined.push(b.table);
      const frame = frames[frames.length - 1];
      if (frame && frame.depth === depth) frame.tables.push(b.table);
    }
    return b;
  };
  const resolveColumn = (c: Cur, alias: string, column: string, prefix?: string): { key: ColumnKey; table: SqlTable; via: SqlPair["via"] } | "temp" | null => {
    let b = c.aliases.get(alias.toLowerCase());
    if (!b && prefix) b = bindName(`${prefix}.${alias}`);
    if (!b) { const t = cat.table(alias); if (t) b = { kind: "real", table: t }; }
    if (!b) return null;
    if (b.kind === "real") {
      const col = b.table.columns.get(cat.norm(column));
      return col ? { key: `${b.table.key}.${col}`, table: b.table, via: "direct" } : null;
    }
    if (b.kind === "unknown") return /^[#@]/.test(b.name) ? "temp" : null;
    const [table, ...more] = b.tables.filter((t) => t.columns.has(cat.norm(column)));
    if (!table || more.length) return b.via === "temp" ? "temp" : null;
    return { key: `${table.key}.${table.columns.get(cat.norm(column))}`, table, via: b.via };
  };
  const literal = (c: Cur, alias: string, column: string, values: string) => {
    const hit = resolveColumn(c, alias, column);
    if (!hit || hit === "temp") return;
    const vals = [...values.matchAll(new RegExp(LIT, "g"))].map((m) => cleanLiteral(m[0])).filter(goodValue);
    if (vals.length) c.literals.push({ column: hit.key, values: vals });
  };

  for (const m of clean.matchAll(TOKEN)) {
    const g = m.groups as Partial<Record<TokenGroup, string>>;
    const at = m.index;
    if (g.lc && g.lcc && g.lcv) { literal(ensure(at), g.lc, g.lcc, g.lcv); continue; }
    if (g.li && g.lic && g.liv) { literal(ensure(at), g.li, g.lic, g.liv); continue; }
    if (g.rl && g.rlc && g.rlv) { literal(ensure(at), g.rl, g.rlc, g.rlv); continue; }
    if (g.str) continue;
    if (g.iac && g.isc && g.ist) {
      const c = ensure(at), inner = bindName(g.ist), target = inner.kind === "real" && inner.table.kind === "table" ? inner.table : undefined;
      const to = target?.columns.get(cat.norm(g.isc)), outer = c.joined.at(-1);
      // Without an alias the column belongs to the statement's only table.
      const bareColumn = outer && c.tables.size === 1 && outer.kind === "table" ? outer.columns.get(cat.norm(g.iac)) : undefined;
      const qualified = g.ia ? resolveColumn(c, g.ia, g.iac) : null;
      const from = g.ia ? (qualified && qualified !== "temp" && qualified.table.kind === "table" ? qualified.key : undefined) : bareColumn && outer && `${outer.key}.${bareColumn}`;
      if (from && target && to && from !== `${target.key}.${to}`) c.pairs.push({ a: from, b: `${target.key}.${to}`, group: ++groupSeq, via: "direct" });
      continue;
    }
    if (g.us) {
      const [right, ...left] = cur ? [...(cur as Cur).joined].reverse() : [], id = ++groupSeq;
      for (const name of g.us.split(",").map((x) => cat.norm(x.trim()))) {
        const other = left.find((t) => t.columns.has(name)), b = right?.columns.get(name);
        if (right && other && b && right !== other && right.kind === "table" && other.kind === "table") (cur as Cur | null)?.pairs.push({ a: `${other.key}.${other.columns.get(name)}`, b: `${right.key}.${b}`, group: id, via: "direct" });
      }
      continue;
    }
    if (g.ea && g.eac && g.eb && g.ebc) {
      const c = ensure(at);
      const a = resolveColumn(c, g.ea, g.eac, g.ea0), b = resolveColumn(c, g.eb, g.ebc, g.eb0);
      if (a === "temp" || b === "temp") { unresolvedTemp++; continue; }
      if (inSet || !a || !b || a.key === b.key || a.table.kind === "view" || b.table.kind === "view") continue;
      const via = a.via !== "direct" ? a.via : b.via;
      c.pairs.push({ a: a.key, b: b.key, group: group(), via });
      continue;
    }
    if (g.dv) {
      ensure(at);
      if (g.dv.toUpperCase() === "FROM") fromDepth = depth;
      depth++;
      frames.push({ depth, tables: [] });
      continue;
    }
    if (g.ins) {
      if (depth === 0) start("INSERT", at);
      ensure(at).fill = g.ins.toLowerCase();
      continue;
    }
    if (g.bv && g.bn) {
      const verb = g.bv.toUpperCase();
      if (verb === "UPDATE" && depth === 0 && !inOpenWith()) start("UPDATE", at);
      const c = ensure(at);
      if (verb === "UPDATE" && c.kind === "WITH") c.sawBody = true;
      if (verb === "INTO" && /^[#@]/.test(g.bn)) { c.fill = g.bn.toLowerCase(); continue; }
      bind(c, g.bn, g.ba);
      if (verb === "FROM") { fromDepth = depth; inSet = false; }
      else if (verb === "JOIN") groupAt.delete(depth);
      continue;
    }
    if (g.cte) {
      if (depth === 0) start("WITH", at);
      depth++;
      frames.push({ depth, tables: [], cte: g.cte.toLowerCase() });
      continue;
    }
    if (g.cte2) {
      if (cur && (cur as Cur).kind === "WITH" && !(cur as Cur).sawBody && depth === 0) { depth++; frames.push({ depth, tables: [], cte: g.cte2.toLowerCase() }); continue; }
      depth++;
      continue;
    }
    if (g.cn) {
      if (cur && fromDepth === depth) {
        const b = bindName(g.cn);
        if (b.kind !== "unknown" || /^[#@]/.test(g.cn)) bind(cur, g.cn, g.ca);
      }
      continue;
    }
    if (g.cl) { ensure(at); inSet = false; groupAt.set(depth, ++groupSeq); if (g.cl.toUpperCase() !== "ON") fromDepth = -1; continue; }
    if (g.so) { prevSetOp = true; continue; }
    if (g.kw) {
      const k = g.kw.toUpperCase();
      if (depth === 0) {
        const c = cur as Cur | null;
        if (k === "SELECT" && c && (prevSetOp || ((c.kind === "INSERT" || c.kind === "WITH") && !c.sawSelect))) { c.sawSelect = true; c.sawBody = true; }
        else if ((k === "INSERT" || k === "DELETE" || k === "MERGE") && c && c.kind === "WITH" && !c.sawBody) { c.sawBody = true; }
        else if (k === "SET" && c && c.kind === "UPDATE") { inSet = true; continue; }
        else start(k, at);
      }
      if (k === "SELECT") fromDepth = -1;
      prevSetOp = false;
      continue;
    }
    if (g.semi) { if (depth === 0) finish(at); continue; }
    if (g.op) { depth++; continue; }
    if (g.cp) {
      const frame = frames[frames.length - 1];
      if (frame && frame.depth === depth) {
        frames.pop();
        if (frame.cte) ctes.set(frame.cte, frame.tables);
        else if (g.cpa && !NOT_ALIAS.has(g.cpa.toLowerCase()) && cur && frame.tables.length) (cur as Cur).aliases.set(g.cpa.toLowerCase(), { kind: "set", via: "derived", tables: frame.tables });
        const parent = frames[frames.length - 1];
        if (parent && parent.depth === depth - 1) parent.tables.push(...frame.tables);
      }
      for (const d of [...groupAt.keys()]) if (d >= depth) groupAt.delete(d);
      depth = Math.max(0, depth - 1);
    }
  }
  finish(clean.length);
  return { statements, dynamic, unresolvedTemp };
}

/** Parses a text and the dynamic-SQL literals inside it (one level); statement lines refer to the input text. */
export function parseSqlDeep(text: string, cat: SqlCatalog): { statements: SqlStatement[]; unresolvedTemp: number } {
  const top = parseSql(text, cat);
  const out = [...top.statements];
  let unresolvedTemp = top.unresolvedTemp;
  for (const d of top.dynamic) {
    const inner = parseSql(d.text, cat);
    unresolvedTemp += inner.unresolvedTemp;
    for (const s of inner.statements) out.push({ ...s, line: d.line + s.line - 1 });
  }
  return { statements: out, unresolvedTemp };
}