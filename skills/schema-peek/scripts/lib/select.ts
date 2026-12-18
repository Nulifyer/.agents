import { estimateTokens } from "../../../../lib/tokens.ts";
import { disclosedName, type PeekNode, type PeekResult, type RenderOptions, safeText } from "./core.ts";

/**
 * Splits a -s path into names. Names are separated by dots. A name in double quotes may hold dots, and inside the
 * quotes a backslash makes the next character literal, as in "a\"b".
 */
export function parsePath(text: string): string[] {
  const segments: string[] = [];
  let index = 0;
  for (;;) {
    let segment = "";
    if (text[index] === '"') {
      index++;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === "\\" && index + 1 < text.length) index++;
        segment += text[index++];
      }
      if (index >= text.length) throw new Error("-s path has a quote that does not close");
      index++;
      if (index < text.length && text[index] !== ".") throw new Error("-s path needs a dot after a quoted name");
    } else {
      const dot = text.indexOf(".", index);
      const end = dot < 0 ? text.length : dot;
      segment = text.slice(index, end);
      index = end;
      if (!segment) throw new Error('-s path has an empty name; write an empty name as ""');
    }
    segments.push(segment);
    if (index >= text.length) return segments;
    index++;
    if (index >= text.length) throw new Error("-s path ends with a dot");
  }
}

/** Joins names into a path that parsePath reads back, quoting a name that is empty or holds a dot, quote or space. */
export function formatPath(segments: string[]): string {
  return segments.map((segment) => (segment === "" || /[."\\\s]/.test(segment)
    ? `"${segment.replace(/["\\]/g, (character) => `\\${character}`)}"`
    : segment)).join(".");
}

/** The name a line prints, with @ for an attribute, or undefined under --names omit. */
function shownName(node: PeekNode, options: RenderOptions): string | undefined {
  const name = disclosedName(node.name, options.names);
  return name && node.kind === "attribute" ? `@${name}` : name;
}

/** What a path calls a node: the name it prints, or its kind word, such as GET or schemas, when it prints no name. */
function label(node: PeekNode, options: RenderOptions): string {
  return shownName(node, options) ?? safeText(node.kind, 30);
}

function nameMatches(node: PeekNode, segment: string, options: RenderOptions): boolean {
  if (shownName(node, options) === segment) return true;
  // A shown name is cut at 100 characters, so the full name also matches. Hashed names match only as printed.
  return options.names === "show" && node.name !== undefined && (node.kind === "attribute" ? `@${node.name}` : node.name) === segment;
}

/** Names under a node, each once, until the -o budget is spent. Never a value, only names and kind words. */
function namesThere(nodes: PeekNode[], options: RenderOptions, prefix: string): string {
  const names = [...new Set(nodes.map((node) => label(node, options)))];
  let text = prefix;
  for (const [index, name] of names.entries()) {
    const next = `${text}${index ? ", " : ""}${name}`;
    if (estimateTokens(`${next} [more]`) > options.maxOutput) return `${text} [more]`;
    text = next;
  }
  return text;
}

/**
 * Keeps the node a -s path names, with everything under it. Each name matches a child of the node before it: the name
 * a line prints first, then its kind word. A path on a root that is not an object may leave out the $ it prints as.
 */
export function selectPath(result: PeekResult, path: string, options: RenderOptions): PeekResult {
  const segments = parsePath(path);
  const matched: string[] = [];
  let siblings = result.nodes;
  const root = siblings.length === 1 ? siblings[0] : undefined;
  if (root?.kind === "field" && root.name === "$" && !nameMatches(root, segments[0] as string, options)) {
    matched.push(label(root, options));
    siblings = root.children ?? [];
  }
  let selected: PeekNode | undefined;
  for (const segment of segments) {
    const byName = siblings.find((node) => nameMatches(node, segment, options));
    const found = byName ?? siblings.find((node) => safeText(node.kind, 30) === segment);
    if (!found) {
      const where = matched.length ? formatPath(matched) : "";
      if (!siblings.length) throw new Error(`-s: ${where || "the file"} has nothing under it`);
      // The name asked for is not repeated, so an error holds only names the file prints.
      const missing = `-s: ${where ? `no name under ${where}` : "no name at the top level"} matches; names there: `;
      throw new Error(namesThere(siblings, options, missing));
    }
    matched.push(byName ? label(found, options) : safeText(found.kind, 30));
    selected = found;
    siblings = found.children ?? [];
  }
  return { ...result, nodes: selected ? [selected] : [], path: formatPath(matched) };
}
