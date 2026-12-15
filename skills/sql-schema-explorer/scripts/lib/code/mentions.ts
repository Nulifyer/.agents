// Where the code mentions reference-like columns, so that nobody has to search for the ones without a known target.
import { getOrAdd } from "../lookup.ts";
import { modelKey, singular, words } from "../names.ts";
import type { Schema } from "../types.ts";
import type { CodeSite } from "./relations.ts";

export const REFERENCE_LIKE = /(?:_id|_?guid|_?uuid|_fk|_ref|_key|_code|_num|_no)$|(?<=[a-z0-9])(?:Id|ID|Fk|FK|Ref|Key|Code|Num|No)$/;
export const SITES = 3;
/** Same key for `author_id`, `authorId`, and `AuthorID`. */
export const mentionKey = (column: string) => column.replaceAll("_", "").toLowerCase();

/** Columns that may reference a table: reference-like names and names that end in a table's word. Declared keys are left out. */
function wanted(schema: Schema): Set<string> {
  const last = (name: string) => singular(words(name).at(-1) ?? name);
  const tables = new Set(schema.tables.filter((t) => t.kind === "table").flatMap((t) => [last(t.name), modelKey(t.name)]));
  const out = new Set<string>();
  for (const t of schema.tables) {
    const declared = new Set([...t.foreignKeys.flatMap((f) => f.columns), ...(t.primaryKey.length === 1 ? t.primaryKey : [])]);
    for (const c of t.columns) if (!declared.has(c.name) && c.name.length > 3 && (REFERENCE_LIKE.test(c.name) || tables.has(last(c.name)))) out.add(mentionKey(c.name));
  }
  return out;
}

/** How much a line says about what the column points at. */
const worth = (line: string) => (/\bjoin\b|\bequals\b|\breferences\b|\bforeign|relation/i.test(line) ? 4
  : /[^<>!=]={1,3}[^>]|\beq\b/.test(line) && (line.match(/\w*(?:id|key|code)\b/gi)?.length ?? 0) > 1 ? 3
  : /\bwhere\b|\bin\b|\bfind\w*\(|\bget\w*\(/i.test(line) ? 2 : 1);

/** Up to three sites per column, most telling first, from different files. */
export function findMentions(schema: Schema, files: { path: string; text: string }[]): Record<string, CodeSite[]> {
  const names = wanted(schema), keyOf = new Map<string, string | null>();
  const found = new Map<string, (CodeSite & { worth: number })[]>();
  for (const f of files) {
    const best = new Map<string, { line: number; worth: number }>();
    for (const [i, line] of f.text.split("\n").entries()) {
      if (line.length > 2000) continue; // generated or packed
      for (const [token] of line.matchAll(/[A-Za-z_]\w{3,}/g)) {
        const key = getOrAdd(keyOf, token, () => { const k = mentionKey(token); return names.has(k) ? k : null; });
        if (key === null) continue;
        const value = worth(line);
        if (value > (best.get(key)?.worth ?? 0)) best.set(key, { line: i + 1, worth: value });
      }
    }
    for (const [key, b] of best) {
      const list = getOrAdd(found, key, () => []);
      list.push({ path: f.path, ...b });
      list.sort((x, y) => y.worth - x.worth);
      list.length = Math.min(list.length, SITES);
    }
  }
  return Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b)).map(([k, sites]) => [k, sites.map(({ path, line }) => ({ path, line }))]));
}
