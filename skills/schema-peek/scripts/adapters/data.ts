import { basename, extname, posix } from "node:path";
import { openZip } from "../../../../lib/zip.ts";
import { attr, kids, parseXml } from "../../../../lib/xml.ts";
import { decodeText, lineFinder, readTarget, requireAccess, type PeekNode, type PeekResult, type RenderOptions } from "../lib/core.ts";

const MAX_DEPTH = 8;
const ARRAY_SAMPLE = 64;
const MAX_ITEMS = 256;

export const DATA_FORMATS = ["json", "jsonl", "yaml", "xml", "csv", "tsv", "env", "xlsx"] as const;
export type DataFormat = (typeof DATA_FORMATS)[number];

export function dataFormatFor(name: string): DataFormat | undefined {
  const fileName = basename(name).toLowerCase();
  if (fileName === ".env" || fileName.startsWith(".env.")) return "env";
  const extension = extname(fileName).slice(1);
  if (extension === "ndjson") return "jsonl";
  if (extension === "yml") return "yaml";
  return (DATA_FORMATS as readonly string[]).includes(extension) ? extension as DataFormat : undefined;
}

function valueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (value instanceof Date) return "date-time";
  return typeof value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

/** Describes every value seen at one path, so later records refine types the first record left open. */
function describe(values: unknown[], name: string | undefined, depth: number): PeekNode {
  const node: PeekNode = { kind: "field", name };
  const types = new Set<string>();
  const records = values.filter(isRecord);
  const arrays = values.filter(Array.isArray);
  for (const value of values) if (!isRecord(value) && !Array.isArray(value)) types.add(valueType(value));
  if (records.length) types.add("object");
  if (depth >= MAX_DEPTH) {
    if (arrays.length) types.add("array");
    node.dataType = [...types].sort().join("|");
    node.traits = ["depth-limited"];
    return node;
  }
  if (arrays.length) {
    const items: unknown[] = [];
    let sampled = false;
    for (const array of arrays) {
      if (array.length > ARRAY_SAMPLE) sampled = true;
      items.push(...array.slice(0, ARRAY_SAMPLE));
      if (items.length >= MAX_ITEMS) {
        sampled ||= array !== arrays.at(-1);
        break;
      }
    }
    const item = items.length ? describe(items, undefined, depth + 1) : undefined;
    const itemType = item?.dataType ?? "unknown";
    types.add(itemType.includes("|") ? `(${itemType})[]` : `${itemType}[]`);
    if (item?.children?.length) node.children = item.children;
    if (sampled) node.traits = [`sampled=${ARRAY_SAMPLE}`];
  }
  if (records.length) {
    const keys = [...new Set(records.flatMap((record) => Object.keys(record)))];
    const children = keys.map((key) => {
      const present = records.filter((record) => Object.hasOwn(record, key));
      const child = describe(present.map((record) => record[key]), key, depth + 1);
      if (present.length < records.length) child.optional = true;
      return child;
    });
    node.children = [...(node.children ?? []), ...children];
  }
  node.dataType = [...types].sort().join("|") || "unknown";
  return node;
}

/** The root prints only when it is not a plain object; an object root's keys start at the left margin. */
export function treeResult(format: string, value: unknown, incomplete = false): PeekResult {
  const root = describe([value], "$", 0);
  const nodes = root.dataType === "object" ? root.children ?? [] : [root];
  return { format, access: "observed", nodes, incomplete };
}

function parseJson(source: string, description: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(`Invalid ${description}; source text was not included`);
  }
}

function parseYaml(source: string): unknown {
  try {
    return Bun.YAML.parse(source);
  } catch {
    throw new Error("Invalid YAML; source text was not included");
  }
}

function parseDelimitedRecords(source: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  const finish = () => {
    fields.push(field);
    while (fields.at(-1) === "") fields.pop();
    if (fields.some((value) => value.length > 0)) records.push(fields);
    fields = [];
    field = "";
  };
  for (let index = 0; index < source.length && records.length <= ARRAY_SAMPLE; index++) {
    const character = source[index];
    if (character === '"') {
      if (quoted && source[index + 1] === '"') {
        field += '"';
        index++;
      } else quoted = !quoted;
    } else if (character === delimiter && !quoted) {
      fields.push(field);
      field = "";
    } else if ((character === "\n" || character === "\r") && !quoted) {
      if (character === "\r" && source[index + 1] === "\n") index++;
      finish();
    } else field += character;
  }
  finish();
  return records;
}

function textType(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "null";
  if (/^(?:true|false)$/i.test(trimmed)) return "boolean";
  if (/^[+-]?\d+$/.test(trimmed)) return "integer";
  if (/^[+-]?(?:\d+\.\d*|\d*\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return "number";
  if (/^\d{4}-\d{2}-\d{2}(?:[T ][^\s]+)?$/.test(trimmed)) return "date-time";
  return "string";
}

/** A first-row cell that is a number is not printed as a column name. */
function looksNumeric(cell: string): boolean {
  const type = textType(cell.trim());
  return cell.trim() !== "" && (type === "integer" || type === "number");
}

/** An email, URL or long text in the first row means the whole row is data, so none of it is printed. */
function looksLikeDataRow(cells: string[]): boolean {
  return cells.some((cell) => {
    const trimmed = cell.trim();
    return trimmed.length > 64 || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) || /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/i.test(trimmed);
  });
}

function delimitedResult(format: "csv" | "tsv", source: string, header: boolean): PeekResult {
  const parsed = parseDelimitedRecords(source, format === "tsv" ? "\t" : ",").slice(0, ARRAY_SAMPLE + 1);
  if (parsed.length === 0) return { format, access: "observed", nodes: [] };
  const first = parsed[0] as string[];
  const records = parsed.slice(header ? 1 : 0);
  const width = Math.max(first.length, ...records.map((record) => record.length));
  const dataRow = header && looksLikeDataRow(first);
  let dataLikeHeader = dataRow;
  const nodes = Array.from({ length: width }, (_, index): PeekNode => {
    const types = [...new Set(records.map((record) => textType(record[index] ?? "")))].sort();
    const cell = header ? first[index] ?? "" : "";
    const dataLike = dataRow || looksNumeric(cell);
    dataLikeHeader ||= dataLike;
    return { kind: "column", name: cell && !dataLike ? cell : `column_${index + 1}`, dataType: types.join("|") || "unknown" };
  });
  const notes = [
    ...(records.length >= ARRAY_SAMPLE ? [`sampled ${ARRAY_SAMPLE} rows`] : []),
    ...(dataLikeHeader ? ["first row read as header: --no-header if it is data"] : []),
  ];
  return { format, access: "observed", nodes, notes: notes.length ? notes : undefined };
}

/** Index of the quote that closes a value, or -1. Double-quoted values may escape a quote with a backslash. */
function closingQuote(text: string, quote: string): number {
  for (let index = 0; index < text.length; index++) {
    if (quote === '"' && text[index] === "\\") index++;
    else if (text[index] === quote) return index;
  }
  return -1;
}

function envResult(source: string): PeekResult {
  const nodes: PeekNode[] = [];
  const byName = new Map<string, PeekNode>();
  let openQuote: string | undefined;
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    // Lines inside a multi-line quoted value are value text, never keys.
    if (openQuote) {
      if (closingQuote(line, openQuote) >= 0) openQuote = undefined;
      continue;
    }
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*/.exec(line);
    const key = match?.[1];
    if (!match || !key) continue;
    const quote = line[match[0].length];
    if ((quote === '"' || quote === "'") && closingQuote(line.slice(match[0].length + 1), quote) < 0) openQuote = quote;
    const existing = byName.get(key);
    if (existing) {
      existing.traits = ["redefined"];
      continue;
    }
    const node: PeekNode = { kind: "key", name: key, locator: { type: "line", start: index + 1 } };
    byName.set(key, node);
    nodes.push(node);
  }
  return { format: "env", access: "observed", nodes };
}

function xmlAttributeNames(fragment: string): string[] {
  const names: string[] = [];
  for (const match of fragment.matchAll(/([A-Za-z_][\w.:-]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/g)) {
    const name = match[1] as string;
    if (name !== "xmlns" && !name.startsWith("xmlns:")) names.push(name);
  }
  return names;
}

function xmlResult(source: string): PeekResult {
  const lineAt = lineFinder(source);
  const roots: PeekNode[] = [];
  const rootElements = new Set<string>();
  const stack: Array<{ name: string; node?: PeekNode; childElements: Set<string> }> = [];
  let incomplete = false;
  for (const match of source.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<\/?(?:[^>"']|"[^"]*"|'[^']*')+>/g)) {
    const token = match[0];
    if (token.startsWith("<!") || token.startsWith("<?")) continue;
    if (token.startsWith("</")) {
      const closingName = /^<\/\s*([A-Za-z_][\w.:-]*)/.exec(token)?.[1];
      if (!closingName || stack.pop()?.name !== closingName) incomplete = true;
      continue;
    }
    const opening = /^<\s*([A-Za-z_][\w.:-]*)([\s\S]*?)\/?\s*>$/.exec(token);
    if (!opening) {
      incomplete = true;
      continue;
    }
    const elementName = opening[1] as string;
    const parentFrame = stack.at(-1);
    if (parentFrame?.node && !parentFrame.node.children) parentFrame.node.children = [];
    const siblings = parentFrame?.node?.children ?? roots;
    const seen = parentFrame?.childElements ?? rootElements;
    const repeated = seen.has(elementName);
    seen.add(elementName);
    let node: PeekNode | undefined;
    if (stack.length < MAX_DEPTH) {
      node = siblings.find((candidate) => candidate.kind === "element" && candidate.name === elementName);
      if (!node) {
        node = { kind: "element", name: elementName, locator: { type: "line", start: lineAt(match.index) } };
        siblings.push(node);
      } else if (repeated) node.traits = ["repeated"];
      for (const attributeName of xmlAttributeNames(opening[2] ?? "")) {
        node.children ??= [];
        if (!node.children.some((child) => child.kind === "attribute" && child.name === attributeName)) {
          node.children.push({ kind: "attribute", name: attributeName });
        }
      }
    } else incomplete = true;
    if (!/\/\s*>$/.test(token)) stack.push({ name: elementName, node, childElements: new Set() });
  }
  if (stack.length > 0) incomplete = true;
  if (roots.length === 0) throw new Error("No XML elements found");
  for (const root of roots) sortAttributesFirst(root);
  return { format: "xml", access: "observed", nodes: roots, incomplete };
}

function sortAttributesFirst(node: PeekNode): void {
  if (!node.children) return;
  node.children.sort((left, right) => Number(right.kind === "attribute") - Number(left.kind === "attribute"));
  for (const child of node.children) sortAttributesFirst(child);
}

/** Lists sheets and the table parts each sheet references, without opening cell data. */
function xlsxResult(bytes: Buffer): PeekResult {
  const zip = openZip(bytes);
  const xml = (part: string) => {
    const text = zip.text(part);
    return text === undefined ? undefined : parseXml(text);
  };
  const relationships = (part: string): Map<string, string> => {
    const relsPart = posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`);
    const root = kids(xml(relsPart), "Relationships")[0];
    return new Map(kids(root, "Relationship").map((rel) => {
      const target = attr(rel, "Target") ?? "";
      return [attr(rel, "Id") ?? "", target.startsWith("/") ? target.slice(1) : posix.normalize(posix.join(posix.dirname(part), target))];
    }));
  };
  const workbook = kids(xml("xl/workbook.xml"), "workbook")[0];
  if (!workbook) throw new Error("Not an XLSX workbook");
  const workbookRels = relationships("xl/workbook.xml");
  const nodes: PeekNode[] = [];
  for (const sheet of kids(kids(workbook, "sheets")[0], "sheet")) {
    const sheetNode: PeekNode = { kind: "sheet", name: attr(sheet, "name") ?? "sheet" };
    const hidden = attr(sheet, "state");
    if (hidden && hidden !== "visible") sheetNode.traits = [hidden];
    const sheetPart = workbookRels.get(attr(sheet, "r:id") ?? "");
    const tables = sheetPart ? [...relationships(sheetPart).values()].filter((target) => /\/tables\/[^/]+\.xml$/.test(target)) : [];
    for (const tablePart of tables) {
      const table = kids(xml(tablePart), "table")[0];
      if (!table) continue;
      const columns = kids(kids(table, "tableColumns")[0], "tableColumn");
      const range = attr(table, "ref");
      sheetNode.children ??= [];
      sheetNode.children.push({
        kind: "table",
        name: attr(table, "displayName") ?? attr(table, "name") ?? posix.basename(tablePart),
        locator: range ? { type: "cells", range } : undefined,
        children: columns.map((column, index): PeekNode => ({ kind: "column", name: attr(column, "name") ?? `column_${index + 1}` })),
      });
    }
    nodes.push(sheetNode);
  }
  return { format: "xlsx", access: "metadata", nodes };
}

export async function peekData(
  path: string,
  virtualName: string | undefined,
  format: DataFormat | undefined,
  header: boolean,
  options: RenderOptions,
): Promise<PeekResult> {
  const name = path === "-" ? virtualName : path;
  const resolved = format ?? (name ? dataFormatFor(name) : undefined);
  if (!resolved) throw new Error(`Unknown data format for ${name ?? "stdin"}; pass --as json|jsonl|yaml|xml|csv|tsv|env|xlsx`);
  requireAccess(options, resolved === "xlsx" ? "metadata" : "observed", resolved);
  const target = await readTarget(path, virtualName);
  if (resolved === "xlsx") return xlsxResult(target.bytes);
  const source = decodeText(target.bytes);
  if (resolved === "env") return envResult(source);
  if (resolved === "xml") return xmlResult(source);
  if (resolved === "csv" || resolved === "tsv") return delimitedResult(resolved, source, header);
  if (resolved === "json") return treeResult("json", parseJson(source, "JSON"));
  if (resolved === "yaml") return treeResult("yaml", parseYaml(source));
  const lines = source.split(/\r?\n/).filter((line) => line.trim());
  const records = lines.slice(0, ARRAY_SAMPLE).map((line, index) => parseJson(line, `JSONL record ${index + 1}`));
  return treeResult("jsonl", records, lines.length > ARRAY_SAMPLE);
}
