import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { estimateTokens } from "../../../../lib/tokens.ts";

export type Access = "declared" | "metadata" | "observed";
export type NameDisclosure = "show" | "hash" | "omit";

export type Locator =
  | { type: "line"; start: number; end?: number }
  | { type: "byte"; start: number; end?: number }
  | { type: "cells"; range: string };

/** One output line. Field-like kinds print as `name: type`; other kinds print their kind word first. */
export type PeekNode = {
  kind: string;
  name?: string;
  dataType?: string;
  optional?: boolean;
  traits?: string[];
  locator?: Locator;
  children?: PeekNode[];
};

export type PeekResult = {
  format: string;
  access: Access;
  nodes: PeekNode[];
  incomplete?: boolean;
  notes?: string[];
  /** The -s path of the part shown, as printed names. */
  path?: string;
};

export type RenderOptions = {
  maxOutput: number;
  names: NameDisclosure;
  access?: Access;
};

/** Output budgets are estimated tokens, since that is what the output costs the agent that reads it. */
export const DEFAULT_OUTPUT_TOKENS = 400;
export const MIN_OUTPUT_TOKENS = 50;
export const MAX_OUTPUT_TOKENS = 40_000;

/**
 * Nesting at which a walk stops with an error. No real document nests this deep, but a hostile one can, and a YAML
 * alias can even refer to itself. Without it a walk would overflow the stack or never end.
 */
export const MAX_NESTING = 1_000;

export function nestingError(): Error {
  return new Error(`Nested more than ${MAX_NESTING.toLocaleString()} levels deep, or a YAML alias refers to itself`);
}

/** Kinds that print without a kind word, as `name: type`. */
export const FIELD_KINDS = new Set(["field", "column", "key", "parameter", "element", "attribute", ""]);

export function safeText(value: string, maximum = 100): string {
  const printable = [...value].map((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? " " : character;
  }).join("");
  const normalized = printable.replace(/\s+/g, " ").trim();
  return normalized.length <= maximum ? normalized : `${normalized.slice(0, Math.max(0, maximum - 1))}…`;
}

export function disclosedName(value: string | undefined, mode: NameDisclosure): string | undefined {
  if (!value || mode === "omit") return undefined;
  if (mode === "show") return safeText(value);
  return `#${createHash("sha256").update(value).digest("hex").slice(0, 10)}`;
}

const PUBLIC_TYPE_WORDS = new Set([
  "array", "bigint", "bigserial", "bit", "blob", "bool", "boolean", "byte", "bytes", "char", "character",
  "date", "decimal", "double", "enum", "float", "int", "integer", "interval", "json", "jsonb", "long", "map",
  "null", "number", "numeric", "object", "precision", "real", "record", "ref", "serial", "set", "short", "smallint",
  "smallserial", "string", "text", "time", "timestamp", "tinyint", "unknown", "untyped", "uuid", "varchar",
  "varying", "void", "without", "with", "zone",
  // Parquet physical and logical types.
  "group", "list", "int8", "int16", "int32", "int64", "int96", "uint8", "uint16", "uint32", "uint64", "float16",
  "byte_array", "fixed_len_byte_array", "bson", "variant", "geometry", "geography", "millis", "micros", "nanos", "utc",
  // SQL types beyond the common ones.
  "binary", "bytea", "datetime", "datetime2", "datetimeoffset", "float4", "float8", "int2", "int4", "longblob", "longtext",
  "mediumblob", "mediumint", "mediumtext", "money", "nchar", "ntext", "nvarchar", "smalldatetime", "timestamptz",
  "tinyblob", "tinytext", "uniqueidentifier", "unsigned", "varbinary", "xml", "year", "max",
]);

/** `enum(...)` and `set(...)` hold their literals in the type text, so only the bare word is kept. */
function withoutLiterals(value: string): string {
  return value.replace(/\b(enum|set)\s*\([\s\S]*$/i, (_, word: string) => word.toLowerCase());
}

/** Characters of a type that print. An adapter may drop text past this, as long as what prints stays the same. */
export const TYPE_TEXT_SHOWN = 80;

function dataTypeText(value: string, mode: NameDisclosure): string {
  const type = safeText(withoutLiterals(value), TYPE_TEXT_SHOWN);
  if (mode === "show") return type;
  return type.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (word) => {
    if (PUBLIC_TYPE_WORDS.has(word.toLowerCase())) return word;
    return disclosedName(word, mode) ?? "type";
  });
}

function traitText(value: string, mode: NameDisclosure): string {
  const trait = safeText(value, 60);
  if (mode === "show" || !trait.includes("=")) return trait;
  if (/^[^=]+=[+-]?\d+(?:\.\d+)?$/.test(trait)) return trait;
  if (/^(?:runtime|version)=v?\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.-]+)?$/i.test(trait)) return trait;
  const separator = trait.indexOf("=");
  const key = trait.slice(0, separator);
  const raw = trait.slice(separator + 1);
  if (key === "fk") {
    const disclosed = raw.split(".").map((part) => disclosedName(part, mode)).filter(Boolean);
    return disclosed.length ? `${key}=${disclosed.join(".")}` : key;
  }
  const disclosed = disclosedName(raw, mode);
  return disclosed ? `${key}=${disclosed}` : key;
}

function locatorText(locator: Locator | undefined): string {
  if (!locator) return "";
  if (locator.type === "line") return ` :${locator.start}${locator.end && locator.end !== locator.start ? `-${locator.end}` : ""}`;
  if (locator.type === "byte") return ` b${locator.start}${locator.end !== undefined ? `-${locator.end}` : ""}`;
  return ` ${safeText(locator.range, 40)}`;
}

function nodeLine(node: PeekNode, options: RenderOptions): string {
  let name = disclosedName(node.name, options.names) ?? "";
  if (name && node.kind === "attribute") name = `@${name}`;
  if (name && node.optional) name += "?";
  const type = node.dataType ? dataTypeText(node.dataType, options.names) : "";
  const fieldLike = FIELD_KINDS.has(node.kind);
  const parts: string[] = [];
  if (!fieldLike || !name) parts.push(safeText(node.kind, 30));
  if (name) parts.push(type ? `${name}:` : name);
  if (type) parts.push(type);
  for (const trait of node.traits ?? []) parts.push(traitText(trait, options.names));
  return parts.filter(Boolean).join(" ") + locatorText(node.locator);
}

type Group = { node: PeekNode; count: number };

/**
 * Groups identical adjacent siblings, which print as one line ending in ×N. A tree may share a node or a children list
 * in many places, as a described YAML alias does, so lines, signatures and groups are kept per node and per list. Each
 * shared part is then compared once, however many paths lead to it.
 */
function grouper(options: RenderOptions): { line: (node: PeekNode) => string; groups: (nodes: PeekNode[]) => Group[] } {
  const lines = new WeakMap<PeekNode, string>();
  const signatures = new WeakMap<PeekNode, number>();
  const interned = new Map<string, number>();
  const grouped = new WeakMap<PeekNode[], Group[]>();
  const line = (node: PeekNode): string => {
    const known = lines.get(node);
    if (known !== undefined) return known;
    const text = nodeLine(node, options);
    lines.set(node, text);
    return text;
  };
  // Two subtrees get the same number exactly when they print the same lines.
  const signature = (node: PeekNode): number => {
    let id = signatures.get(node);
    if (id !== undefined) return id;
    const key = [line(node), ...groups(node.children ?? []).map(({ node: child, count }) => `${signature(child)}×${count}`)].join("\n");
    id = interned.get(key) ?? interned.size;
    interned.set(key, id);
    signatures.set(node, id);
    return id;
  };
  const groups = (nodes: PeekNode[]): Group[] => {
    let list = grouped.get(nodes);
    if (list) return list;
    list = [];
    for (const node of nodes) {
      const previous = list.at(-1);
      if (previous && signature(previous.node) === signature(node)) previous.count++;
      else list.push({ node, count: 1 });
    }
    grouped.set(nodes, list);
    return list;
  };
  return { line, groups };
}

/** One line per node, depth first, indented one space per level. Lines are made only as the caller takes them. */
function* renderLines(nodes: PeekNode[], options: RenderOptions): Generator<string> {
  const { line, groups } = grouper(options);
  const stack = [{ groups: groups(nodes), index: 0, level: 0 }];
  while (stack.length > 0) {
    const frame = stack.at(-1) as (typeof stack)[number];
    const group = frame.groups[frame.index++];
    if (!group) {
      stack.pop();
      continue;
    }
    yield " ".repeat(frame.level) + line(group.node) + (group.count > 1 ? ` ×${group.count}` : "");
    if (group.node.children?.length) stack.push({ groups: groups(group.node.children), index: 0, level: frame.level + 1 });
  }
}

/**
 * First line: format and access, plus names= when not shown and path= for a part chosen with -s. Then one node per line,
 * indented one space per level, until the -o budget is spent.
 */
export function renderPeek(result: PeekResult, options: RenderOptions): string {
  const header = `${result.format} ${result.access}${options.names === "show" ? "" : ` names=${options.names}`}${result.path ? ` path=${result.path}` : ""}`;
  const tail = [
    ...(result.notes ?? []).map((note) => `[${safeText(note, 120)}]`),
    ...(result.incomplete ? ["[incomplete]"] : []),
  ];
  const reserve = tail.reduce((sum, line) => sum + estimateTokens(`\n${line}`), 0) + estimateTokens("\n[more]");
  const lines = [header];
  let used = estimateTokens(header);
  let more = false;
  for (const line of renderLines(result.nodes, options)) {
    const cost = estimateTokens(`\n${line}`);
    if (used + cost + reserve > options.maxOutput) {
      more = true;
      break;
    }
    lines.push(line);
    used += cost;
  }
  if (more) lines.push("[more]");
  return [...lines, ...tail].join("\n");
}

let stdinBytes: Promise<Buffer> | undefined;

/** Reads a file, or stdin once when path is "-"; later stdin reads reuse the same bytes. */
export async function readTarget(path: string, virtualName?: string): Promise<{ name: string; bytes: Buffer }> {
  if (path !== "-") return { name: path, bytes: await readFile(path) };
  if (!virtualName) throw new Error("stdin requires a virtual filename, such as - data.json");
  stdinBytes ??= Bun.stdin.arrayBuffer().then((buffer) => Buffer.from(buffer));
  return { name: virtualName, bytes: await stdinBytes };
}

/** Returns a function mapping a string index to its one-based line, by binary search over line starts. */
export function lineFinder(source: string): (index: number) => number {
  const starts = [0];
  for (let index = 0; index < source.length; index++) if (source.charCodeAt(index) === 10) starts.push(index + 1);
  return (index) => {
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((starts[middle] ?? 0) <= index) low = middle + 1;
      else high = middle;
    }
    return low;
  };
}

const ACCESS_RANK: Record<Access, number> = { declared: 0, metadata: 1, observed: 2 };

/** --access names the broadest access allowed: declared < metadata < observed. */
export function accessAllows(options: RenderOptions, needed: Access): boolean {
  return !options.access || ACCESS_RANK[needed] <= ACCESS_RANK[options.access];
}

export function requireAccess(options: RenderOptions, needed: Access, what: string): void {
  if (!accessAllows(options, needed)) throw new Error(`${what} needs --access ${needed}; --access ${options.access} does not allow it`);
}

/** Text of a file: a UTF-8 BOM is dropped, and a UTF-16 BOM selects UTF-16. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return Buffer.from(bytes.subarray(3)).toString("utf8");
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return Buffer.from(bytes.subarray(2)).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2))).swap16().toString("utf16le");
  return Buffer.from(bytes).toString("utf8");
}
