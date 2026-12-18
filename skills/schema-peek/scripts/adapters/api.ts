// biome-ignore-all lint/complexity/useLiteralKeys: TypeScript requires bracket access for schema dictionaries.
import { basename, extname } from "node:path";
import {
  accessAllows,
  decodeText,
  lineFinder,
  MAX_NESTING,
  nestingError,
  readTarget,
  requireAccess,
  type PeekNode,
  type PeekResult,
  type RenderOptions,
  TYPE_TEXT_SHOWN,
} from "../lib/core.ts";
import { treeResult, yamlErrorText } from "./data.ts";

type ObjectValue = Record<string, unknown>;

function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function refName(schema: ObjectValue): string | undefined {
  return string(schema["$ref"])?.split("/").at(-1);
}

/**
 * Type text of a schema object. A YAML alias can put one schema under many names or in a oneOf many times over, so
 * each object's text is worked out once. Text past what prints is dropped, so a type built from nested aliases stays
 * short. Whitespace is collapsed first, as printing does, so what prints does not change. `union` says whether the
 * whole text has a |, which decides the parentheses an array type gets.
 */
type TypeText = { text: string; union: boolean; height: number };
const typeTexts = new WeakMap<ObjectValue, TypeText>();
const TYPE_TEXT_KEPT = TYPE_TEXT_SHOWN * 2;

function typeLeaf(value: string, height = 0): TypeText {
  const text = [...value].map((character) => (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? " " : character)).join("").replace(/\s+/g, " ");
  return { text: text.slice(0, TYPE_TEXT_KEPT), union: text.includes("|"), height };
}

/** A $ref is printed by name and never followed, so only nesting written out in full, or a YAML alias, goes deep. */
function schemaType(schema: ObjectValue, depth = 0): TypeText {
  if (depth > MAX_NESTING) throw nestingError();
  const known = typeTexts.get(schema);
  if (known) {
    if (depth + known.height > MAX_NESTING) throw nestingError();
    return known;
  }
  const result = schemaTypeOnce(schema, depth);
  typeTexts.set(schema, result);
  return result;
}

function schemaTypeOnce(schema: ObjectValue, depth: number): TypeText {
  const reference = refName(schema);
  if (reference) return typeLeaf(reference);
  const type = schema["type"];
  const items = object(schema["items"]);
  if (type === "array" || (!type && items)) {
    const item = items ? schemaType(items, depth + 1) : typeLeaf("unknown", -1);
    const text = item.union ? `(${item.text})[]` : `${item.text}[]`;
    return { text: text.slice(0, TYPE_TEXT_KEPT), union: item.union, height: item.height + 1 };
  }
  if (typeof type === "string") return typeLeaf(type);
  if (Array.isArray(type)) return typeLeaf(type.filter((item): item is string => typeof item === "string").join("|"));
  for (const combinator of ["oneOf", "anyOf", "allOf"]) {
    const options = schema[combinator];
    if (!Array.isArray(options)) continue;
    const separator = combinator === "allOf" ? "&" : "|";
    let text = "";
    let union = separator === "|" && options.length > 1;
    let height = 0;
    for (const [index, option] of options.entries()) {
      const part = schemaType(object(option) ?? {}, depth + 1);
      height = Math.max(height, part.height + 1);
      union ||= part.union;
      if (text.length <= TYPE_TEXT_KEPT) text += (index ? separator : "") + part.text;
    }
    return { text: text.slice(0, TYPE_TEXT_KEPT), union, height };
  }
  return typeLeaf(object(schema["properties"]) ? "object" : "unknown");
}

/**
 * Properties of an object schema, or of an array's item schema, as children. One list per schema object, shared by
 * every alias of it, with the nesting levels below it.
 */
const childLists = new WeakMap<ObjectValue, { children?: PeekNode[]; height: number }>();

function schemaChildren(schema: ObjectValue, depth: number): { children?: PeekNode[]; height: number } {
  const known = childLists.get(schema);
  if (known) {
    if (depth + known.height - 1 > MAX_NESTING) throw nestingError();
    return known;
  }
  const target = object(schema["items"]) && !object(schema["properties"]) ? object(schema["items"]) ?? {} : schema;
  const properties = object(target["properties"]);
  if (!properties) return { height: 0 };
  if (depth > MAX_NESTING) throw nestingError();
  const requiredValue = target["required"];
  const required = new Set(Array.isArray(requiredValue) ? requiredValue.filter((item): item is string => typeof item === "string") : []);
  let height = 1;
  const children = Object.entries(properties).map(([key, value]) => {
    const property = object(value) ?? {};
    const below = schemaChildren(property, depth + 1);
    height = Math.max(height, below.height + 1);
    return { kind: "field", name: key, dataType: schemaType(property).text, optional: !required.has(key) || undefined, children: below.children };
  });
  const result = { children, height };
  childLists.set(schema, result);
  return result;
}

function schemaNode(kind: string, name: string | undefined, schema: ObjectValue, required: boolean, depth = 0): PeekNode {
  return { kind, name, dataType: schemaType(schema).text, optional: !required || undefined, children: schemaChildren(schema, depth).children };
}

const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace", "query"]);

function parameterNode(value: unknown): PeekNode {
  const parameter = object(value) ?? {};
  const reference = refName(parameter);
  if (reference) return { kind: "param", dataType: reference };
  const schema = object(parameter["schema"]) ?? parameter;
  const location = string(parameter["in"]);
  return {
    kind: "parameter",
    name: string(parameter["name"]),
    dataType: schemaType(schema).text,
    optional: parameter["required"] !== true || undefined,
    traits: location ? [location] : undefined,
    children: location === "body" ? schemaChildren(schema, 0).children : undefined,
  };
}

function contentNodes(kind: string, content: ObjectValue | undefined, required: boolean): PeekNode[] {
  return Object.entries(content ?? {}).map(([mediaType, mediaValue]) =>
    schemaNode(kind, mediaType, object(object(mediaValue)?.["schema"]) ?? {}, required)
  );
}

function openApiResult(root: ObjectValue): PeekResult {
  const nodes: PeekNode[] = [];
  for (const [path, pathValue] of Object.entries(object(root["paths"]) ?? {})) {
    const pathItem = object(pathValue) ?? {};
    const shared = Array.isArray(pathItem["parameters"]) ? pathItem["parameters"] : [];
    const operations: PeekNode[] = [];
    for (const [method, operationValue] of Object.entries(pathItem)) {
      if (!METHODS.has(method.toLowerCase())) continue;
      const operation = object(operationValue) ?? {};
      const parameters = Array.isArray(operation["parameters"]) ? operation["parameters"] : [];
      const requestBody = object(operation["requestBody"]);
      const children = [
        ...[...shared, ...parameters].map(parameterNode),
        ...contentNodes("body", object(requestBody?.["content"]), requestBody?.["required"] === true),
      ];
      for (const [status, responseValue] of Object.entries(object(operation["responses"]) ?? {})) {
        const response = object(responseValue) ?? {};
        const reference = refName(response);
        const swaggerSchema = object(response["schema"]);
        const content = contentNodes(status, object(response["content"]), true);
        if (content.length) children.push(...content);
        else if (swaggerSchema) children.push(schemaNode(status, undefined, swaggerSchema, true));
        else children.push({ kind: status, dataType: reference });
      }
      operations.push({ kind: method.toUpperCase(), name: string(operation["operationId"]), children });
    }
    nodes.push({ kind: "", name: path, children: operations });
  }
  const schemas = object(object(root["components"])?.["schemas"]) ?? object(root["definitions"]);
  if (schemas) {
    nodes.push({ kind: "schemas", children: Object.entries(schemas).map(([name, schema]) => schemaNode("field", name, object(schema) ?? {}, true)) });
  }
  const version = string(root["openapi"]) ?? string(root["swagger"]);
  // The version is file text, so only a plain version number reaches the header.
  const shown = version && /^\d{1,3}(?:\.\d{1,3}){0,3}$/.test(version) ? `openapi-${version}` : "openapi";
  return { format: shown, access: "declared", nodes };
}

function jsonSchemaResult(root: ObjectValue): PeekResult {
  // `title` is prose from the file, so the root prints without a name.
  const nodes: PeekNode[] = [schemaNode("schema", undefined, root, true)];
  const definitions = object(root["$defs"]) ?? object(root["definitions"]);
  if (definitions) {
    nodes.push({ kind: "defs", children: Object.entries(definitions).map(([name, schema]) => schemaNode("field", name, object(schema) ?? {}, true)) });
  }
  return { format: "json-schema", access: "declared", nodes };
}

/**
 * Blanks comments and string literals, keeping newlines and every offset, so structure can be scanned
 * without reading text that may hold values. GraphQL comments start with #; protobuf uses // and slash-star.
 */
function maskCommentsAndStrings(source: string, language: "graphql" | "proto"): string {
  const masked = source.split("");
  const blank = (from: number, to: number) => {
    for (let at = from; at < Math.min(to, masked.length); at++) if (masked[at] !== "\n" && masked[at] !== "\r") masked[at] = " ";
  };
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    const lineComment = language === "graphql" ? character === "#" : source.startsWith("//", index);
    if (lineComment) {
      const end = source.slice(index).search(/[\r\n]/);
      const stop = end < 0 ? source.length : index + end;
      blank(index, stop);
      index = stop;
    } else if (language === "proto" && source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      const stop = end < 0 ? source.length : end + 2;
      blank(index, stop);
      index = stop;
    } else if (language === "graphql" && source.startsWith('"""', index)) {
      const end = source.indexOf('"""', index + 3);
      const stop = end < 0 ? source.length : end + 3;
      blank(index, stop);
      index = stop;
    } else if (character === '"' || (language === "proto" && character === "'")) {
      let stop = index + 1;
      while (stop < source.length && source[stop] !== character && source[stop] !== "\n") stop += source[stop] === "\\" ? 2 : 1;
      blank(index, stop + 1);
      index = stop + 1;
    } else index++;
  }
  return masked.join("");
}

/** Index of the brace that closes the one at `open`, or -1 when the text ends first. */
function closingBrace(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "{") depth++;
    else if (text[index] === "}" && --depth === 0) return index;
  }
  return -1;
}

/** Blanks every balanced group opened by `open`, keeping newlines and offsets. */
function blankGroups(text: string, open: string, close: string): string {
  const out = text.split("");
  let depth = 0;
  for (let index = 0; index < out.length; index++) {
    const character = out[index];
    if (character === open) depth++;
    if (depth > 0 && character !== "\n" && character !== "\r") out[index] = " ";
    if (character === close && depth > 0) depth--;
  }
  return out.join("");
}

type Statement = { start: number; text: string; open?: number; close?: number };

/** Splits a masked body at `;` and at each top-level block, with absolute offsets. */
function statements(text: string, offset: number): { list: Statement[]; incomplete: boolean } {
  const list: Statement[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === ";") {
      list.push({ start: offset + start, text: text.slice(start, index) });
      start = index + 1;
    } else if (text[index] === "{") {
      const close = closingBrace(text, index);
      list.push({ start: offset + start, text: text.slice(start, index), open: offset + index, close: offset + (close < 0 ? text.length : close) });
      if (close < 0) return { list, incomplete: true };
      index = close;
      start = close + 1;
    }
  }
  if (text.slice(start).trim()) list.push({ start: offset + start, text: text.slice(start) });
  return { list, incomplete: false };
}

const GRAPHQL_DEFINITION = /\b(type|input|interface|enum|scalar|union|directive)\s+@?([_A-Za-z][_0-9A-Za-z]*)/g;

function graphQlResult(source: string): PeekResult {
  const lineAt = lineFinder(source);
  const syntax = maskCommentsAndStrings(source, "graphql");
  const nodes: PeekNode[] = [];
  let incomplete = false;
  const definition = new RegExp(GRAPHQL_DEFINITION);
  for (let match = definition.exec(syntax); match; match = definition.exec(syntax)) {
    const kind = match[1] as string;
    const node: PeekNode = { kind, name: match[2], locator: { type: "line", start: lineAt(match.index) } };
    nodes.push(node);
    if (!["type", "input", "interface", "enum"].includes(kind)) continue;
    const open = syntax.indexOf("{", definition.lastIndex);
    const next = new RegExp(GRAPHQL_DEFINITION.source, "g");
    next.lastIndex = definition.lastIndex;
    const following = next.exec(syntax);
    if (open < 0 || (following && following.index < open)) continue;
    let close = closingBrace(syntax, open);
    if (close < 0) {
      incomplete = true;
      close = syntax.length;
    }
    // Arguments, directive arguments and object defaults are blanked, so each `name: Type` left is a field.
    const body = blankGroups(blankGroups(syntax.slice(open + 1, close), "(", ")"), "{", "}");
    if (kind === "enum") {
      const members = [...body.matchAll(/(?<![@\w])[_A-Za-z]\w*/g)].length;
      if (members) node.traits = [`members=${members}`];
    } else {
      node.children = [...body.matchAll(/([_A-Za-z]\w*)\s*:\s*([[\]!_0-9A-Za-z]+)/g)].map((field): PeekNode => ({
        kind: "field",
        name: field[1],
        dataType: field[2],
        locator: { type: "line", start: lineAt(open + 1 + field.index) },
      }));
    }
    definition.lastIndex = close + 1;
  }
  return { format: "graphql", access: "declared", nodes, incomplete };
}

const PROTO_FIELD = /^\s*(repeated\s+|optional\s+|required\s+)?([.\w]+(?:\s*<[^>]*>)?)\s+(\w+)\s*=\s*\d+/;

/** One message, enum, oneof or service body, with nested declarations as children. */
function protoBody(syntax: string, open: number, close: number, kind: string, lineAt: (index: number) => number, state: { incomplete: boolean }, depth: number): { children: PeekNode[]; members: number } {
  if (depth > MAX_NESTING) throw nestingError();
  const { list, incomplete } = statements(syntax.slice(open + 1, close), open + 1);
  if (incomplete) state.incomplete = true;
  const children: PeekNode[] = [];
  let members = 0;
  for (const statement of list) {
    const first = statement.start + statement.text.search(/\S|$/);
    const declaration = statement.open !== undefined ? /^\s*(message|enum|oneof)\s+(\w+)\s*$/.exec(statement.text) : null;
    if (declaration && statement.close !== undefined) {
      children.push(protoNode(syntax, declaration[1] as string, declaration[2] as string, first, statement.open as number, statement.close, lineAt, state, depth + 1));
      continue;
    }
    if (kind === "service") {
      const rpc = /^\s*rpc\s+(\w+)\s*\(([^)]*)\)\s*returns\s*\(([^)]*)\)/.exec(statement.text);
      if (rpc) children.push({ kind: "rpc", name: rpc[1], dataType: `${rpc[2]?.trim()} -> ${rpc[3]?.trim()}`, locator: { type: "line", start: lineAt(first) } });
    } else if (kind === "enum") {
      if (/^\s*(?!option\b|reserved\b)[A-Za-z_]\w*\s*=\s*-?(?:0x)?[0-9a-fA-F]+/.test(statement.text)) members++;
    } else {
      const field = PROTO_FIELD.exec(statement.text);
      if (!field || ["option", "reserved", "extensions"].includes(field[2] as string)) continue;
      const modifier = field[1]?.trim();
      children.push({
        kind: "field",
        name: field[3],
        dataType: field[2]?.replace(/\s+/g, " "),
        optional: modifier === "optional" || undefined,
        traits: modifier === "repeated" ? ["repeated"] : undefined,
        locator: { type: "line", start: lineAt(first) },
      });
    }
  }
  return { children, members };
}

function protoNode(syntax: string, kind: string, name: string, start: number, open: number, close: number, lineAt: (index: number) => number, state: { incomplete: boolean }, depth = 0): PeekNode {
  const { children, members } = protoBody(syntax, open, close, kind, lineAt, state, depth);
  const locator = { type: "line" as const, start: lineAt(start) };
  if (kind === "enum") return { kind, name, traits: members ? [`members=${members}`] : undefined, locator };
  return { kind, name, locator, children };
}

function protoResult(source: string): PeekResult {
  const lineAt = lineFinder(source);
  const syntax = maskCommentsAndStrings(source, "proto");
  const state = { incomplete: false };
  const { list, incomplete } = statements(syntax, 0);
  const nodes: PeekNode[] = [];
  for (const statement of list) {
    const declaration = /^\s*(message|enum|service)\s+(\w+)\s*$/.exec(statement.text);
    if (!declaration || statement.open === undefined || statement.close === undefined) continue;
    const first = statement.start + statement.text.search(/\S|$/);
    nodes.push(protoNode(syntax, declaration[1] as string, declaration[2] as string, first, statement.open, statement.close, lineAt, state));
  }
  return { format: "protobuf", access: "declared", nodes, incomplete: incomplete || state.incomplete };
}

export const API_EXTENSIONS = [".graphql", ".gql", ".graphqls", ".proto"];

/** True when a JSON or YAML header may be an API contract. peekApi checks the parsed root and reads anything else as data. */
export function looksLikeContract(header: string): boolean {
  return /(?:^|[{,])\s*["']?(?:openapi|swagger|paths|\$schema)["']?\s*:/m.test(header);
}

/** OpenAPI or Swagger by its root keys. */
function isOpenApi(root: ObjectValue): boolean {
  return "openapi" in root || "swagger" in root || object(root["paths"]) !== undefined;
}

/** JSON Schema: `$schema` with a structural keyword. `$schema` alone marks many config files, such as biome.json. */
function isJsonSchema(root: ObjectValue): boolean {
  return "$schema" in root && ["properties", "$defs", "definitions", "type"].some((key) => key in root);
}

export async function peekApi(path: string, virtualName: string | undefined, options: RenderOptions): Promise<PeekResult> {
  requireAccess(options, "declared", "An API contract");
  const target = await readTarget(path, virtualName);
  const source = decodeText(target.bytes);
  const extension = extname(target.name).toLowerCase();
  if ([".graphql", ".gql", ".graphqls"].includes(extension)) return graphQlResult(source);
  if (extension === ".proto") return protoResult(source);
  let parsed: unknown;
  try {
    parsed = extension === ".json" ? JSON.parse(source) : Bun.YAML.parse(source);
  } catch (error) {
    throw new Error(yamlErrorText(error, "Invalid API contract syntax"));
  }
  const root = object(parsed);
  if (root && isOpenApi(root)) return openApiResult(root);
  if (root && isJsonSchema(root)) return jsonSchemaResult(root);
  const format = extension === ".json" ? "json" : "yaml";
  if (accessAllows(options, "observed")) return treeResult(format, parsed);
  throw new Error(`${basename(target.name)} is ${format.toUpperCase()} data, not an OpenAPI or JSON Schema contract; reading it needs --access observed`);
}
