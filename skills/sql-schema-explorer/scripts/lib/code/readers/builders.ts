// Forms shared by many languages: query builders that take column names as strings, migration builders, and SQL DDL.
import { modelKey } from "../../names.ts";
import type { Findings, Reader, Source } from "../relations.ts";
import { closing, inside, options, splitTop, strings, unquote } from "../text.ts";

const SCRIPTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".php", ".cs", ".py", ".rb", ".kt", ".java", ".go"];
const QUOTE = String.raw`["'\x60]`;
const PART = String.raw`${QUOTE}([\w.]+)\.(\w+)${QUOTE}`;
/** `.join('authors as a', 'a.id', '=', 'b.writer')`: Knex, Kysely, Laravel, SqlKata. */
const COLUMN_ARGUMENTS = new RegExp(String.raw`(?:[jJ]oin\w*|\bon|\bonRef|\bandOn|\bwhereColumn|\bwhereRef)\s*\((?:\s*${QUOTE}[\w.]+(?:\s+(?:as\s+)?\w+)?${QUOTE}\s*,)?\s*${PART}\s*,\s*(?:${QUOTE}=${QUOTE}\s*,\s*)?${PART}`, "gi");
const CONDITION = /([\w.]+)\.(\w+)\s*=\s*([\w.]+)\.(\w+)/g;
/** Where code names an alias, as [table, alias]: `'books as b'`, `from books b`, `'books', 'b'`, `Book, 'b'`; and the array key form `'b' => 'books'`. */
const ALIASES = [
  new RegExp(String.raw`${QUOTE}([\w.]+)\s+(?:as\s+)?(\w+)(?=${QUOTE}|\s+on\b)`, "gi"), /\b(?:from|join)\s+[`"[]?([\w.]+)[`"\]]?\s+(?:as\s+)?(\w+)/gi,
  new RegExp(String.raw`(?:${QUOTE}([\w.]+)${QUOTE}|\b([A-Z]\w*)(?:::class)?)\s*,(?=\s*${QUOTE}(\w+)${QUOTE})`, "g"),
];
const JOIN_TYPE = /^(?:inner|left|right|full|outer|cross)\b/i;
/** Whole string literals, also those that quote names inside. */
const STRING = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`([^`]*)`/g;
const ALIAS_KEY = /["'](\w+)["']\s*=>\s*["']([\w.]+)["']/g;

/** Query builders that take column names or join conditions as strings. */
export const queryBuilders: Reader = {
  exts: SCRIPTS, comments: "c", hint: /(?:[jJ]oin\w*|\bon|\bwhereColumn|\bonRef|\bwhereRef)\s*\(/,
  read(files, out: Findings) {
    for (const src of files) {
      const { text } = src, tool = src.ext === ".php" ? "PHP query builder" : src.ext === ".cs" ? "SqlKata" : "query builder";
      const aliases = [
        ...ALIASES.flatMap((re) => [...text.matchAll(re)].map((m) => ({ at: m.index, table: m[1] ?? m[2] ?? "", alias: m.at(-1) ?? "" }))),
        ...[...text.matchAll(ALIAS_KEY)].map((m) => ({ at: m.index, table: m[2] ?? "", alias: m[1] ?? "" })),
      ].filter((a) => !JOIN_TYPE.test(a.table));
      /** The name itself when it is a table, else what the nearest aliases stand for. */
      const owners = (name: string, at: number) => [name, ...aliases.filter((a) => a.alias === name && a.at < at + 600).sort((x, y) => Math.abs(at - x.at) - Math.abs(at - y.at)).slice(0, 3).map((a) => a.table)];
      const compare = (at: number, [, a = "", x = "", b = "", y = ""]: RegExpMatchArray) => { if (a !== b) out.compare(tool, src, at, [[[owners(a, at), x], [owners(b, at), y]]]); };
      for (const m of text.matchAll(COLUMN_ARGUMENTS)) compare(m.index, m);
      for (const m of text.matchAll(/[jJ]oin\w*\s*\(/g)) {
        const call = inside(text, m.index + m[0].length - 1);
        if (call.length > 2000) continue;
        for (const [, double, single, back] of call.matchAll(STRING)) for (const c of (double ?? single ?? back ?? "").replace(/[`"[\]]/g, "").matchAll(CONDITION)) compare(m.index, c);
      }
    }
  },
};

/** Knex, Kysely, Laravel, and Rails migrations: foreign keys inside `create table` and `alter table` blocks. */
export const migrations: Reader = {
  exts: SCRIPTS, comments: "c", hint: /\breferences\b|\bconstrained\b|\badd_foreign_key\b|\bforeignIdFor\b|addForeignKeyConstraint/,
  read(files, out: Findings) {
    for (const src of files) {
      if (src.ext === ".rb") { rails(src, out); continue; }
      const tool = src.ext === ".php" ? "Laravel migrations" : "migrations", { text } = src;
      for (const m of text.matchAll(/(?:\bSchema\s*::\s*(?:\w+\([^)]*\)\s*->\s*)?(?:create|table)|\.(?:createTable\w*|alterTable|table))\s*\(\s*(["'`])([\w.]+)\1/g)) {
        const table = m[2], open = text.indexOf("(", m.index + m[0].search(/\(\s*["'`]/)), end = closing(text, open);
        // The callback body, and the chain that follows the call (Kysely).
        const chain = /^\s*\./.test(text.slice(end + 1, end + 200)) ? splitTop(text.slice(end + 1, end + 6000), ";")[0] ?? "" : "", body = text.slice(open + 1, end) + chain;
        for (const s of body.matchAll(/(?:\$?\w+)\s*(?:\.|->)\s*(\w+)\(([^()]*)\)((?:\s*(?:\.|->)\s*\w+\((?:[^()]|\([^()]*\))*\))*)/g)) {
          const [, call = "", args = "", tail = ""] = s, offset = open + 1 + s.index, own = strings(args);
          const ref = strings(tail.match(/(?:\.|->)\s*references\(([^)]*)\)/)?.[1]), on = unquote(tail.match(/(?:\.|->)\s*(?:inTable|on)\(([^)]*)\)/)?.[1]);
          const dotted = ref[0]?.includes(".") ? ref[0].split(".") : undefined;
          if (ref.length && (on || dotted)) out.link(tool, src, offset, table, /^(?:foreign|dropForeign)$/.test(call) && !/\[/.test(args) ? own.slice(0, 1) : /\[/.test(args) ? strings(args.slice(args.indexOf("["), args.indexOf("]"))) : own.slice(0, 1), on ?? dotted?.slice(0, -1).join("."), dotted ? [dotted.at(-1)] : ref);
          const constrained = tail.match(/->\s*constrained\(([^)]*)\)/);
          if (constrained) {
            const given = options(constrained[1]), names = strings(constrained[1]), column = own[0] ?? `${modelKey(args.replace(/::class.*/, "").split("\\").at(-1) ?? "")}_id`;
            out.link(tool, src, offset, table, [column], unquote(given.get("table")) ?? names[0] ?? column.replace(/_id$/, ""), [given.size ? unquote(given.get("column")) : names[1]]);
          }
        }
        for (const c of body.matchAll(/\.addColumn\(\s*(["'`])(\w+)\1(?:(?!\.addColumn\()[\s\S])*?\.references\(\s*(["'`])([\w.]+)\.(\w+)\3/g)) out.link(tool, src, open + c.index, table, [c[2]], c[4], [c[5]]);
        for (const c of body.matchAll(/\.addForeignKeyConstraint\(/g)) {
          const [, columns, to, refs] = splitTop(inside(body, c.index + c[0].length - 1));
          out.link(tool, src, open + c.index, table, strings(columns), unquote(to), strings(refs));
        }
      }
    }
  },
};

function rails(src: Source, out: Findings): void {
  const tool = "Rails migrations", { text } = src;
  const singularId = (table: string) => `${table.split(".").at(-1)?.replace(/ies$/, "y").replace(/(x|ch|sh|s)es$/, "$1").replace(/(?<!s)s$/, "")}_id`;
  for (const m of text.matchAll(/\badd_foreign_key\s*\(?\s*[:"'](\w[\w.]*)["']?\s*,\s*[:"'](\w[\w.]*)["']?([^\n]*)/g)) {
    const o = options(m[3]?.replace(/^\s*,/, "").replace(/\)\s*$/, ""));
    out.link(tool, src, m.index, m[1], [unquote(o.get("column")) ?? singularId(m[2] ?? "")], m[2], [unquote(o.get("primary_key"))]);
  }
  const reference = (table: string | undefined, name: string, rest: string, offset: number) => {
    const o = options(rest.replace(/^\s*,/, "")), key = o.get("foreign_key");
    if (key && key !== "false" && !o.has("polymorphic")) out.link(tool, src, offset, table, [`${name}_id`], unquote(options(key).get("to_table")) ?? name);
  };
  for (const m of text.matchAll(/\badd_(?:reference|belongs_to)\s*\(?\s*:(\w+)\s*,\s*:(\w+)([^\n]*)/g)) reference(m[1], m[2] ?? "", m[3] ?? "", m.index);
  for (const m of text.matchAll(/\b(?:create|change)_table\s*\(?\s*[:"'](\w[\w.]*)["']?[^\n]*\bdo\s*\|(\w+)\|([\s\S]*?)^\s*end\b/gm)) {
    const at = m.index + m[0].indexOf(m[3] ?? "");
    for (const r of (m[3] ?? "").matchAll(/\.(?:references|belongs_to)\s*\(?\s*:(\w+)([^\n]*)/g)) reference(m[1], r[1] ?? "", r[2] ?? "", at + r.index);
  }
}

const NAME = String.raw`((?:[\w$]+|"[^"]+"|\[[^\]]+\]|\x60[^\x60]+\x60)(?:\s*\.\s*(?:[\w$]+|"[^"]+"|\[[^\]]+\]|\x60[^\x60]+\x60))*)`;
const bare = (s: string | undefined) => (s ?? "").replace(/[[\]"`\s]/g, "");
const columns = (s: string | undefined) => (s ? s.split(",").map(bare).filter(Boolean) : []);
/** Foreign keys that scripts declare, also when the database itself has none. */
export const ddl: Reader = {
  exts: [".sql"], comments: "none", hint: /\bREFERENCES\b/i,
  read(files, out) {
    const FK = new RegExp(String.raw`\bFOREIGN\s+KEY\s*(?:[\w$"\x60[\]]+\s*)?\(([^()]*)\)\s*REFERENCES\s+${NAME}\s*(?:\(([^()]*)\))?`, "gi");
    const INLINE = new RegExp(String.raw`^\s*${NAME}\s[\s\S]*?\bREFERENCES\s+${NAME}\s*(?:\(([^()]*)\))?`, "i");
    for (const src of files) {
      const text = src.text.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
      for (const m of text.matchAll(new RegExp(String.raw`\b(CREATE\s+(?:\w+\s+)*?TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE(?:\s+(?:ONLY|IF\s+EXISTS))*)\s+${NAME}`, "gi"))) {
        const table = bare(m[2]), from = m.index + m[0].length, create = /^create/i.test(m[1] ?? ""), open = text.indexOf("(", from);
        if (create && text.slice(from, open).trim()) continue;
        const body = create ? text.slice(open + 1, closing(text, open)) : text.slice(from).split(/;|^\s*GO\s*$|\bALTER\s+TABLE\b|\bCREATE\s/im)[0] ?? "", start = create ? open + 1 : from;
        for (const k of body.matchAll(FK)) out.link("SQL DDL", src, start + k.index, table, columns(k[1]), bare(k[2]), columns(k[3]));
        if (!create) continue;
        let at = 0;
        for (const part of splitTop(body)) {
          at = Math.max(at, body.indexOf(part, at));
          const inline = /\bFOREIGN\s+KEY\b/i.test(part) ? null : part.match(INLINE);
          if (inline) out.link("SQL DDL", src, start + at, table, [bare(inline[1])], bare(inline[2]), columns(inline[3]));
        }
      }
    }
  },
};
