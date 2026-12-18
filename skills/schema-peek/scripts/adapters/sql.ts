// Tables, columns, keys, indexes and views declared in SQL schema files and dumps. Data is skipped unread.
import { createReadStream } from "node:fs";
import { basename } from "node:path";
import { accessAllows, readTarget, requireAccess, type PeekNode, type PeekResult, type RenderOptions } from "../lib/core.ts";
import { type SqlStatement, sqlScanner } from "../lib/sql-scan.ts";

export const SQL_EXTENSIONS = [".sql", ".ddl"];

type Token = { text: string; upper: string; type: "word" | "quoted" | "string" | "number" | "punct" };

type Column = {
  name: string;
  type: string;
  notNull: boolean;
  pk: number;
  fk?: string;
  unique: boolean;
  default: boolean;
  generated: boolean;
  identity: boolean;
};

type Index = { kind: "index" | "unique"; name?: string; columns: string[]; unique: boolean; partial: boolean; line?: number };

type Relation = {
  kind: "table" | "view";
  schema?: string;
  name: string;
  line: number;
  columns: Column[];
  indexes: Index[];
  traits: string[];
};

/** Identifiers, quoted identifiers, emptied strings and punctuation. Strings arrive emptied from the scanner. */
export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /\s+|([A-Za-z_\u0080-￿][\w$\u0080-￿]*|\d[\w.]*)|"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[((?:[^\]'\n]|\]\])*)\]|'(?:[^']|'')*'|(::|.)/gy;
  for (const match of text.matchAll(pattern)) {
    if (match[1] !== undefined) tokens.push({ text: match[1], upper: match[1].toUpperCase(), type: /^\d/.test(match[1]) ? "number" : "word" });
    else if (match[2] !== undefined) tokens.push({ text: match[2].replaceAll('""', '"'), upper: "", type: "quoted" });
    else if (match[3] !== undefined) tokens.push({ text: match[3].replaceAll("``", "`"), upper: "", type: "quoted" });
    else if (match[4] !== undefined) tokens.push({ text: match[4].replaceAll("]]", "]"), upper: "", type: "quoted" });
    else if (match[5] !== undefined) tokens.push({ text: match[5], upper: match[5], type: "punct" });
    else if (match[0].startsWith("'")) tokens.push({ text: "''", upper: "''", type: "string" });
  }
  return tokens;
}

/** A cursor over one statement's tokens. */
class Cursor {
  tokens: Token[];
  at = 0;
  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }
  peek(offset = 0): Token | undefined {
    return this.tokens[this.at + offset];
  }
  done(): boolean {
    return this.at >= this.tokens.length;
  }
  /** True when the next tokens are these unquoted words, which are then taken. */
  accept(...words: string[]): boolean {
    if (!words.every((word, offset) => this.peek(offset)?.type === "word" && this.peek(offset)?.upper === word)) return false;
    this.at += words.length;
    return true;
  }
  is(...words: string[]): boolean {
    const token = this.peek();
    return token?.type === "word" && words.includes(token.upper);
  }
  punct(text: string): boolean {
    if (this.peek()?.text !== text || this.peek()?.type !== "punct") return false;
    this.at++;
    return true;
  }
  /** An identifier: a quoted name, or a word. */
  name(): string | undefined {
    const token = this.peek();
    if (token?.type !== "word" && token?.type !== "quoted") return undefined;
    this.at++;
    return token.text;
  }
  /** A dotted name, as its parts. */
  qualified(): string[] | undefined {
    const first = this.name();
    if (first === undefined) return undefined;
    const parts = [first];
    while (this.peek()?.text === "." && this.peek()?.type === "punct") {
      this.at++;
      const part = this.name();
      if (part === undefined) break;
      parts.push(part);
    }
    return parts;
  }
  /** Skips a parenthesized group when one is next; returns its tokens without the outer parentheses. */
  group(): Token[] | undefined {
    if (this.peek()?.text !== "(" || this.peek()?.type !== "punct") return undefined;
    const start = ++this.at;
    let depth = 1;
    while (this.at < this.tokens.length) {
      const token = this.tokens[this.at++] as Token;
      if (token.type !== "punct") continue;
      if (token.text === "(") depth++;
      else if (token.text === ")" && --depth === 0) return this.tokens.slice(start, this.at - 1);
    }
    return this.tokens.slice(start);
  }
  /** Skips one token, or a whole group when the next token opens one. */
  skip(): void {
    if (!this.group()) this.at++;
  }
}

/** Splits tokens at commas outside parentheses. */
function splitTop(tokens: Token[]): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (token.type === "punct" && token.text === "(") depth++;
    else if (token.type === "punct" && token.text === ")") depth--;
    else if (token.type === "punct" && token.text === "," && depth === 0) {
      parts.push([]);
      continue;
    }
    (parts.at(-1) as Token[]).push(token);
  }
  return parts.filter((part) => part.length > 0);
}

/**
 * Column names of a key or index list. A part that is a name, maybe with ASC, DESC, a collation, an operator class or
 * a MySQL prefix length, gives that name; any other part is an expression.
 */
function keyColumns(tokens: Token[]): string[] {
  return splitTop(tokens).map((part) => {
    const cursor = new Cursor(part);
    const name = cursor.name();
    const next = cursor.peek();
    if (name === undefined) return "expr";
    if (next?.text === "(" && next.type === "punct") {
      const inner = cursor.group() ?? [];
      if (!(inner.length === 1 && /^\d+$/.test(inner[0]?.text ?? ""))) return "expr";
    }
    if (cursor.peek()?.type === "punct" && !["(", ")"].includes(cursor.peek()?.text ?? "")) return "expr";
    return name;
  });
}

/** Words that end a column's type and start its constraints or options. */
const TYPE_END = new Set([
  "CONSTRAINT", "NOT", "NULL", "PRIMARY", "UNIQUE", "REFERENCES", "DEFAULT", "CHECK", "COLLATE", "GENERATED", "AS", "IDENTITY",
  "AUTO_INCREMENT", "AUTOINCREMENT", "COMMENT", "ON", "CHARSET", "ROWGUIDCOL", "SPARSE", "FILESTREAM", "MASKED", "ENCRYPTED",
  "PERSISTED", "STORAGE", "COLUMN_FORMAT", "VISIBLE", "INVISIBLE", "SRID", "COMPRESSION", "KEY",
]);

/** Type text as written: words joined by spaces, parenthesized parts and [] kept close, string literals dropped. */
function typeText(cursor: Cursor): string {
  let text = "";
  for (;;) {
    const token = cursor.peek();
    if (!token) break;
    if (token.type === "word" && TYPE_END.has(token.upper)) break;
    if (token.type === "word" && token.upper === "CHARACTER" && cursor.peek(1)?.upper === "SET") break;
    if (token.type === "punct" && token.text === "(") {
      const inner = cursor.group() ?? [];
      text += `(${inner.filter((part) => part.type !== "string").map((part) => part.text).join("")})`;
      continue;
    }
    // PostgreSQL int[] and int[3] read as a bracketed identifier.
    if (token.type === "quoted" && /^\d*$/.test(token.text) && text) {
      text += `[${token.text}]`;
      cursor.at++;
      continue;
    }
    if (token.type === "punct" && token.text === ".") {
      text += token.text;
      cursor.at++;
      continue;
    }
    if (token.type !== "word" && token.type !== "quoted") break;
    text += `${text && !text.endsWith(".") ? " " : ""}${token.text}`;
    cursor.at++;
  }
  return text.replace(/\(\)/g, "");
}

/** Skips an expression after DEFAULT, ON UPDATE or a similar word, up to the next constraint word. */
function skipExpression(cursor: Cursor): void {
  cursor.skip();
  while (!cursor.done() && !(cursor.peek()?.type === "word" && TYPE_END.has(cursor.peek()?.upper ?? "") && !cursor.is("AS", "KEY"))) cursor.skip();
}

function references(cursor: Cursor): string {
  const target = cursor.qualified() ?? [];
  const columns = keyColumns(cursor.group() ?? []);
  const table = target.at(-1) ?? "";
  return columns[0] ? `${table}.${columns[0]}` : table;
}

/** Column definition after its name. */
function columnDefinition(cursor: Cursor, name: string): Column {
  const column: Column = { name, type: typeText(cursor), notNull: false, pk: 0, unique: false, default: false, generated: false, identity: false };
  while (!cursor.done()) {
    if (cursor.accept("CONSTRAINT")) cursor.name();
    else if (cursor.accept("NOT", "NULL")) column.notNull = true;
    else if (cursor.accept("NULL")) column.notNull = false;
    else if (cursor.accept("PRIMARY", "KEY")) column.pk = 1;
    else if (cursor.accept("UNIQUE")) {
      column.unique = true;
      cursor.accept("KEY");
    } else if (cursor.accept("REFERENCES")) column.fk = references(cursor);
    else if (cursor.accept("DEFAULT")) {
      column.default = true;
      skipExpression(cursor);
    } else if (cursor.accept("GENERATED")) {
      if (cursor.accept("ALWAYS") || cursor.accept("BY", "DEFAULT")) cursor.accept("ON", "NULL");
      cursor.accept("AS");
      if (cursor.accept("IDENTITY")) column.identity = true;
      else column.generated = true;
      cursor.group();
    } else if (cursor.accept("AS")) {
      column.generated = true;
      cursor.group();
    } else if (cursor.accept("IDENTITY") || cursor.accept("AUTO_INCREMENT") || cursor.accept("AUTOINCREMENT")) {
      column.identity = true;
      cursor.group();
    } else if (cursor.accept("ON", "UPDATE") || cursor.accept("COMMENT") || cursor.accept("CHECK")) skipExpression(cursor);
    else if (cursor.accept("COLLATE") || cursor.accept("CHARSET") || cursor.accept("CHARACTER", "SET")) cursor.name();
    else cursor.skip();
  }
  if (/^(?:big|small)?serial\d?$/i.test(column.type)) column.default = true;
  return column;
}

type Constraint = { kind: "pk" | "unique" | "fk" | "index" | "check"; name?: string; columns: string[]; target?: string[] };

/** A table constraint or inline index, or undefined when the tokens start a column. */
function tableConstraint(cursor: Cursor): Constraint | undefined {
  const start = cursor.at;
  let name: string | undefined;
  if (cursor.accept("CONSTRAINT")) name = cursor.name();
  if (cursor.accept("PRIMARY", "KEY")) {
    while (cursor.is("CLUSTERED", "NONCLUSTERED", "USING", "BTREE", "HASH")) cursor.at++;
    return { kind: "pk", name, columns: keyColumns(cursor.group() ?? []) };
  }
  if (cursor.is("UNIQUE") && (name !== undefined || cursor.peek(1)?.type !== "word" || ["KEY", "INDEX", "CLUSTERED", "NONCLUSTERED", "NULLS"].includes(cursor.peek(1)?.upper ?? "") || cursor.peek(2)?.text === "(")) {
    cursor.at++;
    cursor.accept("KEY") || cursor.accept("INDEX");
    while (cursor.is("CLUSTERED", "NONCLUSTERED", "NULLS", "DISTINCT")) cursor.at++;
    if (cursor.peek()?.text !== "(") name = cursor.name() ?? name;
    return { kind: "unique", name, columns: keyColumns(cursor.group() ?? []) };
  }
  if (cursor.accept("FOREIGN", "KEY")) {
    if (cursor.peek()?.text !== "(") name = cursor.name() ?? name;
    const columns = keyColumns(cursor.group() ?? []);
    if (!cursor.accept("REFERENCES")) return { kind: "fk", name, columns };
    const target = cursor.qualified() ?? [];
    const targetColumns = keyColumns(cursor.group() ?? []);
    return { kind: "fk", name, columns, target: [target.at(-1) ?? "", ...targetColumns] };
  }
  if (cursor.accept("CHECK") || cursor.accept("EXCLUDE")) return { kind: "check", name, columns: [] };
  // MySQL KEY name (cols), INDEX (cols), FULLTEXT KEY. A column named key is followed by its type instead.
  const after = cursor.peek(1);
  const keyWord = cursor.is("FULLTEXT", "SPATIAL") || (cursor.is("KEY", "INDEX") && (after?.text === "(" || after?.type === "quoted"
    || (after?.type === "word" && ((cursor.peek(2)?.text === "(" && ["word", "quoted"].includes(cursor.peek(3)?.type ?? "")) || cursor.peek(2)?.upper === "USING"))));
  if (name === undefined && keyWord) {
    cursor.accept("FULLTEXT") || cursor.accept("SPATIAL");
    cursor.accept("KEY") || cursor.accept("INDEX");
    const indexName = cursor.peek()?.text === "(" ? undefined : cursor.name();
    while (cursor.is("CLUSTERED", "NONCLUSTERED", "USING", "BTREE", "HASH")) cursor.at++;
    return { kind: "index", name: indexName, columns: keyColumns(cursor.group() ?? []) };
  }
  if (name !== undefined) return { kind: "check", name, columns: [] };
  cursor.at = start;
  return undefined;
}

/** Holds every relation the file defines, in file order, by lower-case qualified name. */
type Catalog = {
  relations: Map<string, Relation>;
  /** Line of each CREATE TABLE the parser could not read, with its name when known. */
  unparsed: { line: number; name?: string }[];
  data: number[];
};

function key(parts: string[]): string {
  return parts.slice(-2).join(".").toLowerCase();
}

function findRelation(catalog: Catalog, parts: string[]): Relation | undefined {
  const exact = catalog.relations.get(key(parts));
  if (exact) return exact;
  const name = (parts.at(-1) ?? "").toLowerCase();
  const matches = [...catalog.relations.values()].filter((relation) => relation.name.toLowerCase() === name);
  return matches.length === 1 ? matches[0] : undefined;
}

function applyConstraint(relation: Relation, constraint: Constraint, line: number): void {
  const column = (name: string) => relation.columns.find((item) => item.name === name) ?? relation.columns.find((item) => item.name.toLowerCase() === name.toLowerCase());
  if (constraint.kind === "pk") {
    for (const [index, name] of constraint.columns.entries()) {
      const found = column(name);
      if (found) found.pk = index + 1;
    }
  } else if (constraint.kind === "fk" && constraint.target) {
    const [table, ...targets] = constraint.target;
    for (const [index, name] of constraint.columns.entries()) {
      const found = column(name);
      const target = targets[index];
      if (found) found.fk = target ? `${table}.${target}` : table;
    }
  } else if (constraint.kind === "unique" || constraint.kind === "index") {
    relation.indexes.push({ kind: constraint.kind, name: constraint.name, columns: constraint.columns, unique: constraint.kind === "unique", partial: false, line });
  }
}

function parseCreateTable(cursor: Cursor, statement: SqlStatement, catalog: Catalog, options: { temporary: boolean }): void {
  cursor.accept("IF", "NOT", "EXISTS");
  const parts = cursor.qualified();
  if (!parts) {
    catalog.unparsed.push({ line: statement.line });
    return;
  }
  const relation: Relation = { kind: "table", schema: parts.length > 1 ? parts.at(-2) : undefined, name: parts.at(-1) as string, line: statement.line, columns: [], indexes: [], traits: options.temporary ? ["temporary"] : [] };
  catalog.relations.set(key(parts), relation);
  if (cursor.accept("PARTITION", "OF")) {
    relation.traits.push(`partition-of=${cursor.qualified()?.at(-1) ?? ""}`);
    return;
  }
  if (cursor.accept("OF")) {
    relation.traits.push("typed");
    return;
  }
  if (cursor.accept("LIKE")) {
    relation.traits.push(`like=${cursor.qualified()?.at(-1) ?? ""}`);
    return;
  }
  if (cursor.accept("USING")) {
    relation.traits.push("virtual");
    return;
  }
  const body = cursor.group();
  if (!body) {
    if (cursor.is("AS")) relation.traits.push("as-select");
    else {
      relation.traits.push("unparsed");
      catalog.unparsed.push({ line: statement.line, name: relation.name });
    }
    return;
  }
  const constraints: Constraint[] = [];
  let failed = false;
  for (const element of splitTop(body)) {
    const item = new Cursor(element);
    if (item.accept("LIKE")) {
      relation.traits.push(`like=${item.qualified()?.at(-1) ?? ""}`);
      continue;
    }
    if (item.is("PERIOD")) continue;
    const constraint = item.peek()?.type === "word" ? tableConstraint(item) : undefined;
    if (constraint) {
      constraints.push(constraint);
      continue;
    }
    const name = item.name();
    if (name === undefined) {
      failed = true;
      continue;
    }
    relation.columns.push(columnDefinition(item, name));
  }
  for (const constraint of constraints) applyConstraint(relation, constraint, statement.line);
  if (failed || (relation.columns.length === 0 && !relation.traits.some((trait) => trait.startsWith("like=")))) {
    relation.traits.push("unparsed");
    catalog.unparsed.push({ line: statement.line, name: relation.name });
  }
}

/** Output column names of a view: its declared list, or the names in the first SELECT list. */
function viewColumns(cursor: Cursor): string[] {
  const declared = cursor.group();
  if (declared) return keyColumns(declared).filter((name) => name !== "expr");
  while (!cursor.done() && !cursor.is("AS")) cursor.skip();
  let depth = 0;
  while (!cursor.done()) {
    const token = cursor.peek() as Token;
    if (token.type === "punct" && token.text === "(") depth++;
    if (token.type === "punct" && token.text === ")") depth--;
    cursor.at++;
    if (depth === 0 && token.type === "word" && token.upper === "SELECT") break;
  }
  cursor.accept("DISTINCT") || cursor.accept("ALL");
  if (cursor.accept("TOP")) cursor.skip();
  const list: Token[] = [];
  depth = 0;
  while (!cursor.done()) {
    const token = cursor.peek() as Token;
    if (token.type === "punct" && token.text === "(") depth++;
    if (token.type === "punct" && token.text === ")") depth--;
    if (depth === 0 && token.type === "word" && ["FROM", "WHERE", "UNION", "GROUP", "ORDER", "LIMIT", "INTO", "WINDOW", "HAVING"].includes(token.upper)) break;
    list.push(token);
    cursor.at++;
  }
  return splitTop(list).flatMap((part) => {
    const last = part.at(-1);
    const beforeLast = part.at(-2);
    if (!last || (last.type !== "word" && last.type !== "quoted")) return [];
    // A bare literal such as TRUE or NULL is a value, not a name.
    if (part.length === 1 && last.type === "word" && ["TRUE", "FALSE", "NULL"].includes(last.upper)) return [];
    // `expr AS name`, `expr name`, or `table.column`.
    if (beforeLast?.type === "word" && beforeLast.upper === "AS") return [last.text];
    if (part.length === 1 || (beforeLast?.type === "punct" && beforeLast.text === ".")) return [last.text];
    if (beforeLast?.type === "punct" && beforeLast.text === ")") return [last.text];
    if (beforeLast?.type === "word" || beforeLast?.type === "quoted") return [last.text];
    return [];
  });
}

function parseCreateView(cursor: Cursor, statement: SqlStatement, catalog: Catalog, materialized: boolean): void {
  cursor.accept("IF", "NOT", "EXISTS");
  const parts = cursor.qualified();
  if (!parts) return;
  const columns = viewColumns(cursor);
  const relation: Relation = {
    kind: "view",
    schema: parts.length > 1 ? parts.at(-2) : undefined,
    name: parts.at(-1) as string,
    line: statement.line,
    columns: columns.map((name) => ({ name, type: "", notNull: false, pk: 0, unique: false, default: false, generated: false, identity: false })),
    indexes: [],
    traits: materialized ? ["materialized"] : [],
  };
  catalog.relations.set(key(parts), relation);
}

function parseCreateIndex(cursor: Cursor, statement: SqlStatement, catalog: Catalog, unique: boolean): void {
  cursor.accept("CONCURRENTLY");
  cursor.accept("IF", "NOT", "EXISTS");
  const name = cursor.is("ON") ? undefined : cursor.qualified()?.at(-1);
  if (cursor.accept("USING")) cursor.name();
  if (!cursor.accept("ON")) return;
  cursor.accept("ONLY");
  const table = cursor.qualified();
  const relation = table ? findRelation(catalog, table) : undefined;
  if (!relation) return;
  if (cursor.accept("USING")) cursor.name();
  const columns = keyColumns(cursor.group() ?? []);
  let partial = false;
  while (!cursor.done()) {
    if (cursor.accept("WHERE")) {
      partial = true;
      break;
    }
    cursor.skip();
  }
  relation.indexes.push({ kind: "index", name, columns, unique, partial, line: statement.line });
}

/** ALTER TABLE: added columns and constraints, defaults and NOT NULL. Other actions are skipped. */
function parseAlterTable(cursor: Cursor, catalog: Catalog, line: number): void {
  cursor.accept("IF", "EXISTS");
  cursor.accept("ONLY");
  const parts = cursor.qualified();
  const relation = parts ? findRelation(catalog, parts) : undefined;
  if (!relation) return;
  let adding = false;
  for (const action of splitTop(cursor.tokens.slice(cursor.at))) {
    const item = new Cursor(action);
    while (item.accept("WITH", "CHECK") || item.accept("WITH", "NOCHECK")) {
      // SQL Server writes WITH CHECK before ADD.
    }
    if (item.accept("ADD")) adding = true;
    else if (item.is("ALTER", "MODIFY", "CHANGE", "DROP", "RENAME", "OWNER", "SET", "ENABLE", "DISABLE", "CHECK", "NOCHECK", "ATTACH", "DETACH", "CLUSTER", "INHERIT", "REPLICA")) {
      adding = false;
      alterAction(item, relation);
      continue;
    } else if (!adding) continue;
    if (item.accept("COLUMN")) item.accept("IF", "NOT", "EXISTS");
    // SQL Server: ADD [CONSTRAINT name] DEFAULT expr FOR column.
    const start = item.at;
    if (item.accept("CONSTRAINT")) item.name();
    if (item.accept("DEFAULT")) {
      while (!item.done() && !item.is("FOR")) item.skip();
      if (item.accept("FOR")) {
        const target = item.name();
        const found = relation.columns.find((column) => column.name.toLowerCase() === target?.toLowerCase());
        if (found) found.default = true;
      }
      continue;
    }
    item.at = start;
    const constraint = tableConstraint(item);
    if (constraint) {
      applyConstraint(relation, constraint, line);
      continue;
    }
    const name = item.name();
    if (name !== undefined) relation.columns.push(columnDefinition(item, name));
  }
}

function alterAction(item: Cursor, relation: Relation): void {
  const column = (name: string | undefined) => relation.columns.find((entry) => entry.name.toLowerCase() === name?.toLowerCase());
  if (item.accept("ALTER")) {
    item.accept("COLUMN");
    const found = column(item.name());
    if (!found) return;
    if (item.accept("SET", "DEFAULT")) found.default = true;
    else if (item.accept("DROP", "DEFAULT")) found.default = false;
    else if (item.accept("SET", "NOT", "NULL")) found.notNull = true;
    else if (item.accept("DROP", "NOT", "NULL")) found.notNull = false;
    else if (item.accept("ADD", "GENERATED")) found.identity = true;
    else if (item.accept("TYPE") || item.accept("SET", "DATA", "TYPE")) found.type = typeText(item);
    else if (!item.is("SET", "DROP", "RESET", "OPTIONS")) {
      // SQL Server: ALTER COLUMN name type [NOT NULL].
      const replaced = columnDefinition(item, found.name);
      found.type = replaced.type || found.type;
      found.notNull = replaced.notNull;
    }
    return;
  }
  if (item.accept("MODIFY") || item.accept("CHANGE")) {
    const isChange = item.tokens[0]?.upper === "CHANGE";
    item.accept("COLUMN");
    const old = column(item.name());
    const name = isChange ? item.name() : old?.name;
    if (!old || name === undefined) return;
    Object.assign(old, columnDefinition(item, name), { pk: old.pk, fk: old.fk });
    return;
  }
  if (item.accept("DROP")) {
    if (item.is("CONSTRAINT", "PRIMARY", "FOREIGN", "INDEX", "KEY", "CHECK")) return;
    item.accept("COLUMN");
    item.accept("IF", "EXISTS");
    const name = item.name()?.toLowerCase();
    relation.columns = relation.columns.filter((entry) => entry.name.toLowerCase() !== name);
  }
}

function parseStatement(statement: SqlStatement, catalog: Catalog): void {
  const cursor = new Cursor(tokenize(statement.text));
  if (cursor.accept("CREATE")) {
    cursor.accept("OR", "REPLACE") || cursor.accept("OR", "ALTER");
    let temporary = false;
    let unique = false;
    let materialized = false;
    for (;;) {
      if (cursor.is("TEMP", "TEMPORARY", "GLOBAL", "LOCAL")) temporary = true;
      else if (cursor.is("UNIQUE")) unique = true;
      else if (cursor.is("MATERIALIZED")) materialized = true;
      else if (cursor.is("ALGORITHM", "DEFINER", "SQL", "SECURITY")) {
        // MySQL view options: ALGORITHM=x DEFINER=user@host SQL SECURITY x.
        cursor.at++;
        if (cursor.punct("=")) {
          cursor.skip();
          while (cursor.peek()?.text === "@" || cursor.peek(-1)?.text === "@") cursor.at++;
        }
        continue;
      } else if (!cursor.is("UNLOGGED", "VIRTUAL", "RECURSIVE", "CLUSTERED", "NONCLUSTERED", "FULLTEXT", "SPATIAL", "BITMAP", "COLUMNSTORE", "DEFINER", "INVOKER", "DEFINITION", "UNDEFINED", "MERGE", "TEMPTABLE")) break;
      if (cursor.is("VIRTUAL") && cursor.peek(1)?.upper === "TABLE") temporary = false;
      cursor.at++;
    }
    if (cursor.accept("TABLE")) {
      const line = catalog.unparsed.length;
      try {
        parseCreateTable(cursor, statement, catalog, { temporary });
      } catch {
        if (catalog.unparsed.length === line) catalog.unparsed.push({ line: statement.line });
      }
    } else if (cursor.accept("VIEW")) parseCreateView(cursor, statement, catalog, materialized);
    else if (cursor.accept("INDEX")) parseCreateIndex(cursor, statement, catalog, unique);
    return;
  }
  if (cursor.accept("ALTER", "TABLE")) {
    parseAlterTable(cursor, catalog, statement.line);
    return;
  }
  if (cursor.accept("DROP")) {
    if (!cursor.accept("TABLE") && !cursor.accept("VIEW") && !cursor.accept("MATERIALIZED", "VIEW")) return;
    cursor.accept("IF", "EXISTS");
    for (const part of splitTop(cursor.tokens.slice(cursor.at))) {
      const name = new Cursor(part).qualified();
      if (name) catalog.relations.delete(key(name));
    }
  }
}

function columnNode(column: Column, view: boolean): PeekNode {
  const traits = [
    ...(column.notNull ? ["not-null"] : []),
    ...(column.pk ? [`pk=${column.pk}`] : []),
    ...(column.unique ? ["unique"] : []),
    ...(column.default ? ["default"] : []),
    ...(column.identity ? ["identity"] : []),
    ...(column.generated ? ["generated"] : []),
    ...(column.fk ? [`fk=${column.fk}`] : []),
  ];
  return { kind: "column", name: column.name, dataType: column.type || (view ? undefined : "untyped"), traits };
}

function relationNode(relation: Relation): PeekNode {
  const children = relation.columns.map((column) => columnNode(column, relation.kind === "view"));
  for (const index of relation.indexes) {
    const traits = [...(index.kind === "index" && index.unique ? ["unique"] : []), ...(index.partial ? ["partial"] : [])];
    children.push({ kind: index.kind, name: index.name, dataType: `(${index.columns.join(", ")})`, traits, locator: index.line && index.line !== relation.line ? { type: "line", start: index.line } : undefined });
  }
  return { kind: relation.kind, name: relation.name, traits: relation.traits, locator: { type: "line", start: relation.line }, children };
}

/** Relations at the top when the file names at most one schema, otherwise grouped by schema as server catalogs are. */
function catalogNodes(relations: Relation[]): PeekNode[] {
  const schemas = new Set(relations.map((relation) => relation.schema).filter((schema) => schema !== undefined));
  if (schemas.size <= 1) return relations.map(relationNode);
  const nodes: PeekNode[] = [];
  const bySchema = new Map<string, PeekNode>();
  for (const relation of relations) {
    if (relation.schema === undefined) {
      nodes.push(relationNode(relation));
      continue;
    }
    let schema = bySchema.get(relation.schema);
    if (!schema) {
      schema = { kind: "schema", name: relation.schema, children: [] };
      bySchema.set(relation.schema, schema);
      nodes.push(schema);
    }
    schema.children?.push(relationNode(relation));
  }
  return nodes;
}

/**
 * MySQL dumps announce themselves in their first lines; a backticked name after a keyword and versioned comments also
 * mark MySQL. A backtick anywhere else does not: one in a comment would turn a PostgreSQL file's quoted names into strings.
 */
function looksLikeMysql(head: string): boolean {
  return /^-- (?:MySQL|MariaDB) dump|\b(?:TABLE|TABLES|EXISTS|INTO|DATABASE|USE|VIEW|INDEX|ON)\s+`|\/\*M?!\d|\bENGINE\s*=|\bAUTO_INCREMENT\b/im.test(head);
}

/** Text chunks of a file or stdin, decoded as UTF-8 (or UTF-16 with a BOM) without holding the whole input. */
async function* textChunks(path: string, virtualName: string | undefined): AsyncGenerator<string> {
  let decoder: TextDecoder | undefined;
  const decode = (bytes: Uint8Array): string => {
    if (!decoder) {
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
      decoder = new TextDecoder(encoding, { ignoreBOM: false });
    }
    return decoder.decode(bytes, { stream: true });
  };
  if (path === "-") {
    const { bytes } = await readTarget(path, virtualName);
    for (let offset = 0; offset < bytes.length; offset += 1 << 20) yield decode(bytes.subarray(offset, offset + (1 << 20)));
  } else {
    for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) yield decode(chunk as Buffer);
  }
  if (decoder) yield decoder.decode();
}

/** Reads every statement of the file; stops at the first data row when the allowed access forbids reading rows. */
async function readCatalog(path: string, virtualName: string | undefined, options: RenderOptions): Promise<{ catalog: Catalog; open: boolean }> {
  const catalog: Catalog = { relations: new Map(), unparsed: [], data: [] };
  const rowsAllowed = accessAllows(options, "observed");
  const name = path === "-" ? virtualName ?? "stdin" : basename(path);
  let scanner: ReturnType<typeof sqlScanner> | undefined;
  for await (const chunk of textChunks(path, virtualName)) {
    scanner ??= sqlScanner(
      (statement) => parseStatement(statement, catalog),
      (line) => {
        if (!rowsAllowed) {
          throw new Error(`${name} holds data rows (from line ${line}); reading past them needs --access observed. Without it, pass a schema-only file such as pg_dump --schema-only or mysqldump --no-data output`);
        }
        catalog.data.push(line);
      },
      looksLikeMysql(chunk.slice(0, 65_536)),
    );
    scanner.push(chunk);
  }
  const open = scanner?.end() ?? false;
  return { catalog, open };
}

export async function peekSql(path: string, virtualName: string | undefined, tableFocus: string | undefined, options: RenderOptions): Promise<PeekResult> {
  requireAccess(options, "declared", "sql");
  const { catalog, open } = await readCatalog(path, virtualName, options);
  // SQLite's own tables, such as sqlite_sequence in a .dump, are left out as they are for a database file.
  let relations = [...catalog.relations.values()].filter((relation) => !relation.name.toLowerCase().startsWith("sqlite_"));
  if (tableFocus !== undefined) {
    const matches = (relation: Relation, value: string) => relation.name === value || (relation.schema !== undefined && `${relation.schema}.${relation.name}` === value);
    const exact = relations.filter((relation) => matches(relation, tableFocus));
    relations = exact.length ? exact : relations.filter((relation) => matches(relation, tableFocus) || relation.name.toLowerCase() === tableFocus.toLowerCase() || `${relation.schema}.${relation.name}`.toLowerCase() === tableFocus.toLowerCase());
    if (relations.length === 0) throw new Error(`No table or view named ${tableFocus}`);
  }
  const notes: string[] = [];
  const unparsed = tableFocus === undefined ? catalog.unparsed : catalog.unparsed.filter((item) => item.name !== undefined && relations.some((relation) => relation.name === item.name));
  if (unparsed.length) {
    let text = `CREATE TABLE not parsed at`;
    for (const [index, item] of unparsed.entries()) {
      const next = `${text}${index ? "," : ""} :${item.line}`;
      if (next.length > 100) {
        text += ` and ${unparsed.length - index} more`;
        break;
      }
      text = next;
    }
    notes.push(`${text}; the listing is incomplete`);
  }
  if (catalog.relations.size === 0 && !unparsed.length) notes.push("no CREATE TABLE or CREATE VIEW found");
  return {
    format: "sql",
    access: catalog.data.length ? "observed" : "declared",
    nodes: catalogNodes(relations),
    notes: notes.length ? notes : undefined,
    incomplete: open,
  };
}
