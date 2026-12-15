// Light source-text helpers for the model readers. They tolerate any input; a wrong cut only loses a proposal.

const C_TOKENS = /(["'])(?:\\.|(?!\1)[^\\\n])*\1|`(?:\\[\s\S]|[^\\`])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const HASH_TOKENS = /"""[\s\S]*?"""|'''[\s\S]*?'''|(["'])(?:\\.|(?!\1)[^\\\n])*\1|#[^\n]*/g;
const blank = (s: string) => s.replace(/[^\n]/g, " ");

/** Blanks comments without moving offsets. Strings are kept; Python docstrings are blanked. */
export const blankComments = (s: string, style: "c" | "hash"): string => (style === "c"
  ? s.replace(C_TOKENS, (m) => (m.startsWith("/") ? blank(m) : m))
  : s.replace(HASH_TOKENS, (m) => (/^(?:#|"""|''')/.test(m) ? blank(m) : m)));

/** Index just past a quoted string that starts at `i`, or `i` when it does not close. */
function skipString(s: string, i: number): number {
  const quote = s[i];
  for (let k = i + 1; k < s.length; k++) {
    if (s[k] === "\\") k++;
    else if (s[k] === quote) return k + 1;
    else if (s[k] === "\n" && quote !== "`") return i;
  }
  return i;
}
const isQuote = (c: string | undefined) => c === '"' || c === "'" || c === "`";

/** Deeper nesting than source has: brackets that never close, which would make every search run to the end of the file. */
const DEEPEST = 200;
/** Index of the bracket that closes the one at `open`, or the end of the text. Strings are skipped. */
export function closing(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s.charAt(i);
    if (isQuote(c)) i = Math.max(i, skipString(s, i) - 1);
    else if ("([{".includes(c)) { if (++depth > DEEPEST) return i; }
    else if (")]}".includes(c) && --depth === 0) return i;
  }
  return s.length;
}

/** Text between the bracket at `open` and its match. */
export const inside = (s: string, open: number): string => s.slice(open + 1, closing(s, open));

/** Splits at top-level separators; strings and nested brackets stay whole. */
export function splitTop(s: string, separator = ","): string[] {
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (isQuote(c)) i = Math.max(i, skipString(s, i) - 1);
    else if ("([{".includes(c)) i = closing(s, i);
    else if (c === separator) { out.push(s.slice(from, i).trim()); from = i + 1; }
  }
  out.push(s.slice(from).trim());
  return out.filter(Boolean);
}

/** Content of a string literal (`'x'`, `"x"`, `:x`, `@"x"`), or undefined. */
export const unquote = (s: string | undefined): string | undefined => s?.trim().match(/^[@$ubrf]?(["'`])([^"'`]*)\1$/)?.[2] ?? s?.trim().match(/^:(\w+)$/)?.[1];

/** First string literal in the text. */
export const firstString = (s: string | undefined): string | undefined => s?.match(/(["'`])([^"'`\n]+)\1/)?.[2];

/** Every string literal in the text. */
export const strings = (s: string | undefined): string[] => [...(s ?? "").matchAll(/(["'`])([^"'`\n]+)\1/g)].map(([, , text = ""]) => text);

/** Named arguments and object properties: `name: x`, `name = x`, `"name" => x`. */
export function options(body: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of splitTop((body ?? "").trim().replace(/^\{([\s\S]*)\}$/, "$1"))) {
    const [, key, value = ""] = part.match(/^["']?([\w$]+)["']?\s*(?:=>|:|=(?![=>]))\s*([\s\S]*)$/) ?? [];
    if (key) out.set(key, value.trim());
  }
  return out;
}

/** Line numbers (1-based) for offsets of one text. */
export function liner(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return (offset) => {
    let low = 0, high = starts.length;
    while (high - low > 1) { const mid = (low + high) >> 1; if ((starts[mid] ?? 0) <= offset) low = mid; else high = mid; }
    return low + 1;
  };
}

export interface Member { decorators: { name: string; args: string }[]; text: string; offset: number }

/** Class members with their `@Decorator(...)` or `@Annotation(...)` lists (TypeScript, Java, Kotlin). Bodies and initializers are skipped. */
export function members(body: string): Member[] {
  const out: Member[] = [];
  let decorators: Member["decorators"] = [];
  let i = 0;
  while (i < body.length) {
    if (/[\s;,})]/.test(body.charAt(i))) { i++; continue; }
    const decorator = body.charAt(i) === "@" ? /^@(?:field:|get:)?([\w.]+)\s*/.exec(body.slice(i, i + 200)) : null;
    if (decorator) {
      i += decorator[0].length;
      let args = "";
      if (body[i] === "(") { const end = closing(body, i); args = body.slice(i + 1, end); i = end + 1; }
      decorators.push({ name: (decorator[1] ?? "").replace(/^.*\./, ""), args });
      continue;
    }
    const offset = i;
    while (i < body.length && !/[;{=\n]/.test(body.charAt(i))) i = "([".includes(body.charAt(i)) ? closing(body, i) + 1 : i + 1;
    const text = body.slice(offset, i).trim();
    if (body[i] === "{") i = closing(body, i) + 1;
    else if (body[i] === "=") while (i < body.length && !/[;\n]/.test(body.charAt(i))) i = "([{".includes(body.charAt(i)) ? closing(body, i) + 1 : i + 1;
    if (text) out.push({ decorators, text, offset });
    decorators = [];
    if (i === offset) i++;
  }
  return out;
}

/** Prose of the comment block directly above a declaration; attributes and annotations may stand between. Tags and parameters are dropped. */
export function docAbove(raw: string, offset: number): string | undefined {
  const lines = raw.slice(Math.max(0, offset - 3000), offset).split("\n").slice(0, -1);
  while (lines.length && /^\s*(?:[@[][\s\S]*)?$/.test(lines.at(-1) ?? "")) lines.pop();
  const block: string[] = [];
  while (lines.length && /^\s*(?:\/\/|\/?\*|\*\/)/.test(lines.at(-1) ?? "")) block.unshift(lines.pop() ?? "");
  const text = block.map((l) => l.replace(/^\s*(?:\/{2,}|\/?\*+\/?)\s?|\*\/\s*$/g, "")).join("\n").split(/^\s*@\w+/m)[0] ?? "";
  const prose = (text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? text).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return /^[A-Z][^{};=]*\s[^{};=]*\s[^{};=]+$/.test(prose) ? prose : undefined;
}
