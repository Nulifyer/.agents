// SQL-looking string literals from source code, with adjacent concatenations joined. Pure text processing.

export interface CodeUnit { text: string; line: number }

const SQL_HINT = /\b(select|update|insert|delete)\b[\s\S]*\b(from|join|set|into|where)\b|\bjoin\b[\s\S]*\bon\b/i;

type Family = "c" | "cs" | "py" | "vb" | "go" | "java" | "fs" | "rb" | "php" | "rs" | "ps" | "sh";

const FAMILIES: [Family, string][] = [
  ["cs", ".cs .cshtml .razor .aspx .ascx"], ["c", ".ts .tsx .js .jsx .mjs .cjs .mts .cts .vue .svelte .groovy .dart"],
  ["java", ".java .kt .kts .scala .swift .c .cc .cpp .h .hpp"], ["py", ".py .ipynb .r .ex .exs"],
  ["php", ".php"], ["rb", ".rb .pl"], ["go", ".go"], ["vb", ".vb"], ["fs", ".fs"], ["rs", ".rs"], ["ps", ".ps1 .psm1"], ["sh", ".sh"],
];
const FAMILY = new Map(FAMILIES.flatMap(([family, exts]) => exts.split(" ").map((ext): [string, Family] => [ext, family])));
const HASH_COMMENTS = new Set<Family>(["py", "rb", "ps", "sh"]);
/** Languages whose quoted strings may span lines. */
const MULTILINE = new Set<Family>(["php", "rb", "rs", "ps", "sh"]);
/** Languages where `'` does not start a string. */
const CHAR_QUOTE = new Set<Family>(["cs", "java", "go", "vb", "fs", "rs"]);
const HEREDOC = /<<[<~-]?[ \t]*(["']?)([A-Za-z_]\w*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2\b|@(["'])[ \t]*\n([\s\S]*?)\n\4@/y;
const LONGEST_STRING = 20_000;

interface Lit { start: number; end: number; text: string }

/** Tokenizes string literals for a language family; comments are skipped. */
function literals(src: string, family: Family): Lit[] {
  const out: Lit[] = [];
  let i = 0;
  const n = src.length;
  const push = (start: number, end: number, text: string) => out.push({ start, end, text });
  while (i < n) {
    const c = src.charAt(i), d = src[i + 1];
    if (HASH_COMMENTS.has(family)) {
      if (c === "#") { while (i < n && src[i] !== "\n") i++; continue; }
    } else if (family === "vb") {
      if (c === "'") { while (i < n && src[i] !== "\n") i++; continue; }
    } else if (c === "/" && d === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    else if (c === "/" && d === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === "<" && family === "ps" && d === "#") { const e = src.indexOf("#>", i); i = e < 0 ? n : e + 2; continue; }
    if ((c === "<" && d === "<") || (c === "@" && family === "ps")) {
      HEREDOC.lastIndex = i;
      const m = MULTILINE.has(family) ? HEREDOC.exec(src) : null;
      if (m) { push(i, HEREDOC.lastIndex, `\n${m[3] ?? m[5] ?? ""}`); i = HEREDOC.lastIndex; continue; }
    }
    if (family === "fs" && c === "(" && d === "*") { const e = src.indexOf("*)", i + 2); i = e < 0 ? n : e + 2; continue; }

    // Raw / triple-quoted strings: C# """...""" (3+ quotes), Python/Java/F# triple quotes.
    if ((c === '"' || (c === "'" && (family === "py" || family === "c"))) && src[i + 1] === c && src[i + 2] === c) {
      let q = 3;
      while (src[i + q] === c) q++;
      if (family !== "cs") q = 3;
      const fence = c.repeat(q);
      const e = src.indexOf(fence, i + q);
      const end = e < 0 ? n : e;
      push(i, end + q, src.slice(i + q, end));
      i = end + q;
      continue;
    }
    // C# verbatim/interpolated prefixes.
    if (family === "cs" && (c === "@" || c === "$")) {
      let j = i;
      let verbatim = false;
      while (src[j] === "@" || src[j] === "$") { if (src[j] === "@") verbatim = true; j++; }
      if (src[j] === '"' && j > i) {
        if (src[j + 1] === '"' && src[j + 2] === '"') { i = j; continue; }
        let k = j + 1, text = "";
        while (k < n) {
          if (verbatim && src[k] === '"' && src[k + 1] === '"') { text += '"'; k += 2; continue; }
          if (!verbatim && src[k] === "\\") { text += src[k + 1] === "n" ? "\n" : src[k + 1] ?? ""; k += 2; continue; }
          if (src[k] === '"') break;
          text += src[k];
          k++;
        }
        push(i, k + 1, text.replace(/\{[^{}]*\}/g, " @p "));
        i = k + 1;
        continue;
      }
    }
    if (family === "c" && c === "`") {
      let k = i + 1, text = "";
      while (k < n && src[k] !== "`") { if (src[k] === "\\") { text += src[k + 1] ?? ""; k += 2; continue; } text += src[k]; k++; }
      push(i, k + 1, text.replace(/\$\{[^{}]*\}/g, " @p "));
      i = k + 1;
      continue;
    }
    if (family === "go" && c === "`") {
      const e = src.indexOf("`", i + 1);
      const end = e < 0 ? n : e;
      push(i, end + 1, src.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    const quote = c === '"' || (c === "'" && !CHAR_QUOTE.has(family));
    if (quote) {
      let k = i + 1, text = "";
      const multiline = MULTILINE.has(family);
      while (k < n && src[k] !== c && (multiline ? k - i < LONGEST_STRING : src[k] !== "\n")) {
        if (family === "vb" && src[k] === '"' ) break;
        if (family !== "vb" && src[k] === "\\") { text += src[k + 1] === "n" ? "\n" : src[k + 1] ?? ""; k += 2; continue; }
        text += src[k];
        k++;
      }
      if (family === "vb") {
        // VB: "" escapes a quote inside a string.
        k = i + 1; text = "";
        while (k < n) { if (src[k] === '"' && src[k + 1] === '"') { text += '"'; k += 2; continue; } if (src[k] === '"' || src[k] === "\n") break; text += src[k]; k++; }
      }
      if (multiline && src[k] !== c) { i++; continue; } // not a string after all
      push(i, k + 1, text);
      i = k + 1;
      continue;
    }
    if (c === "'" && (family === "cs" || family === "java")) { // char literal
      i += src[i + 1] === "\\" ? 4 : 3;
      continue;
    }
    i++;
  }
  return out;
}

const PLUS = { op: /^\s*\+\s*$/, operand: /^\s*\+\s*[A-Za-z_][\w.]*(?:\(\))?\s*\+\s*$/ };
const CONCATENATION: Partial<Record<Family, { op: RegExp; operand: RegExp }>> = {
  vb: { op: /^\s*(?:&|\+|_\s*\n)\s*(?:_\s*\n\s*)?$/, operand: /^\s*(?:&|\+)\s*[A-Za-z_][\w.]*(?:\(\))?\s*(?:&|\+)\s*$/ },
  py: { op: /^\s*\+?\s*$/, operand: PLUS.operand },
  php: { op: /^\s*\.\s*$/, operand: /^\s*\.\s*\$?[A-Za-z_][\w>$-]*(?:\(\))?\s*\.\s*$/ },
  java: { op: /^\s*(?:\+\s*)?$/, operand: PLUS.operand }, // C and C++ join adjacent strings
};
/** `sb.Append("…"); sb.AppendLine("…")`, `.append("…").append("…")`, and `sql += "…"`. */
const APPEND = /^\s*\)\s*;?\s*(?:[\w.]+)?\.\s*append\w*\(\s*$|^\s*\)?\s*;?\s*\$?[\w.]+\s*(?:\+=|\.=|&=)\s*$/i;
/** Lines of an array that is joined later. */
const NEXT_ITEM = /^\s*,\s*\n\s*$/;
const STATEMENT = /^\s*(?:select|with|insert|update|delete|merge|create|alter)\b/i;

/** Joins the pieces of one string: concatenation with simple operands (identifiers become `@p`), appends, and lists of SQL lines. */
function concatenate(src: string, lits: Lit[], family: Family): Lit[] {
  const merged: Lit[] = [];
  const { op, operand } = CONCATENATION[family] ?? PLUS;
  for (const lit of lits) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const gap = src.slice(prev.end, lit.start);
      if (op.test(gap)) { prev.text += lit.text; prev.end = lit.end; continue; }
      if (operand.test(gap)) { prev.text += ` @p ${lit.text}`; prev.end = lit.end; continue; }
      if (APPEND.test(gap) || (NEXT_ITEM.test(gap) && STATEMENT.test(prev.text) && !STATEMENT.test(lit.text))) {
        prev.text += `${gap.replace(/[^\n]/g, "") || " "}${lit.text}`;
        prev.end = lit.end;
        continue;
      }
    }
    merged.push({ ...lit });
  }
  return merged;
}

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&" };
/** Statements of a MyBatis mapper, without its tags and parameters. */
function mapperUnits(src: string): CodeUnit[] {
  return [...src.matchAll(/<(select|insert|update|delete|sql)\b[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => ({
    line: src.slice(0, m.index).split("\n").length,
    text: m[0].replace(/<!--[\s\S]*?-->|<!\[CDATA\[|\]\]>|<\/?[A-Za-z][^>]*>/g, (t) => t.replace(/[^\n]/g, " ")).replace(/[#$]\{[^{}]*\}/g, "@p").replace(/&\w+;/g, (e) => ENTITIES[e] ?? " "),
  }));
}
/** PHP outside `<?php … ?>` is page text, where an apostrophe is not a string. */
const phpOnly = (src: string) => src.replace(/(^|\?>)[\s\S]*?(<\?(?:php\b|=)|$)/g, (m) => m.replace(/[^\n]/g, " "));

export function sqlUnits(src: string, ext: string): CodeUnit[] {
  if (ext === ".xml") return mapperUnits(src).filter((u) => SQL_HINT.test(u.text));
  const family = FAMILY.get(ext.toLowerCase());
  if (!family) return [];
  const code = family === "php" ? phpOnly(src) : src;
  const lits = concatenate(code, literals(code, family), family);
  const units: CodeUnit[] = [];
  let line = 1, pos = 0;
  for (const lit of lits) {
    if (!SQL_HINT.test(lit.text)) continue;
    for (; pos < lit.start; pos++) if (src.charCodeAt(pos) === 10) line++;
    units.push({ text: lit.text, line });
  }
  return units;
}
