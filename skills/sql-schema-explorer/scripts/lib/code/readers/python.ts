// Python models: SQLAlchemy, SQLModel, Alembic, Django, and Peewee.
import { lastPart } from "../../lookup.ts";
import { snake } from "../../names.ts";
import type { Findings, Reader, Source } from "../relations.ts";
import { firstString, inside, options, splitTop, strings, unquote } from "../text.ts";

interface PyClass { name: string; bases: string; body: string; offset: number }
/** Classes with their indented bodies. */
function classes(text: string): PyClass[] {
  return [...text.matchAll(/^([ \t]*)class\s+(\w+)\s*(?:\(([^)]*)\))?\s*:[^\n]*\n/gm)].map((m) => {
    const [head, indent = "", name = "", bases = ""] = m, offset = m.index + head.length;
    const end = text.slice(offset).search(new RegExp(`^[ \\t]{0,${indent.length}}[^\\s#)\\]}]`, "m"));
    return { name, bases, body: end < 0 ? text.slice(offset) : text.slice(offset, offset + end), offset };
  });
}
const positional = (args: string | undefined) => splitTop(args ?? "").filter((a) => !/^\w+\s*=(?!=)/.test(a));
const names = (s: string | undefined) => strings(s);
/** `authors.id`, `library.authors.id`, or `Author.id` -> owner and column. */
const reference = (s: string | undefined): [string, string] | undefined => {
  const text = unquote(s) ?? s?.trim().replace(/\.c\./, "."), dot = text?.lastIndexOf(".") ?? -1;
  return text && dot > 0 && /^[\w.]+$/.test(text) ? [text.slice(0, dot), text.slice(dot + 1)] : undefined;
};

/** `Column(...)` arguments of one table: names, foreign keys, and composite constraints. */
function tableArguments(tool: string, src: Source, offset: number, owner: string, body: string, out: Findings): void {
  for (const m of body.matchAll(/\bColumn\(/g)) {
    const args = inside(body, m.index + m[0].length - 1), at = args.search(/\bForeignKey\(/);
    if (at < 0) continue;
    const to = reference(positional(inside(args, args.indexOf("(", at)))[0]);
    if (to) out.link(tool, src, offset + m.index, owner, [firstString(positional(args)[0])], to[0], [to[1]]);
  }
  composite(tool, src, offset, owner, body, out);
}
function composite(tool: string, src: Source, offset: number, owner: string, body: string, out: Findings): void {
  for (const m of body.matchAll(/\bForeignKeyConstraint\(/g)) {
    const [from, to] = positional(inside(body, m.index + m[0].length - 1)), refs = names(to).flatMap((r) => { const x = reference(`"${r}"`); return x ? [x] : []; });
    out.link(tool, src, offset + m.index, owner, names(from), refs[0]?.[0], refs.map(([, c]) => c));
  }
}

export const sqlalchemy: Reader = {
  exts: [".py", ".ipynb"], comments: "hash", hint: /sqlalchemy|sqlmodel|alembic|ForeignKey|foreign_key/i,
  read(files, out) {
    const tool = "SQLAlchemy";
    for (const src of files) {
      const { text } = src;
      for (const c of classes(text)) {
        const table = firstString(c.body.match(/__tablename__[^=\n]*=\s*([^\n]+)/)?.[1]), model = !!table || /\btable\s*=\s*True\b/.test(c.bases);
        if (!model) continue;
        const schema = c.body.match(/__table_args__[\s\S]{0,400}?["']schema["']\s*:\s*["'](\w+)["']/)?.[1];
        out.model(c.name, table && `${schema ? `${schema}.` : ""}${table}`);
        for (const f of c.body.matchAll(/^[ \t]+(\w+)\s*(?::[^=\n]+)?=\s*(?:\w+\.)?(?:Column|mapped_column|Field|deferred)\(/gm)) {
          const prop = f[1] ?? "", args = inside(c.body, f.index + f[0].length - 1), named = unquote(positional(args)[0]), at = args.search(/\bForeignKey\(/);
          if (named) out.model(c.name, undefined, { [prop]: named });
          const to = reference(at >= 0 ? positional(inside(args, args.indexOf("(", at)))[0] : options(args).get("foreign_key"));
          if (to) out.link(tool, src, c.offset + f.index + f[0].search(/\w/), c.name, [prop], to[0], [to[1]]);
        }
        composite(tool, src, c.offset, c.name, c.body, out);
      }
      for (const m of text.matchAll(/^[ \t]*(\w+)\s*(?::[^=\n]+)?=\s*(?:\w+\.)?Table\(/gm)) {
        const open = m.index + m[0].length - 1, args = inside(text, open), table = unquote(positional(args)[0]);
        if (!table) continue;
        const schema = unquote(options(args).get("schema"));
        out.model(m[1] ?? "", `${schema ? `${schema}.` : ""}${table}`);
        tableArguments(tool, src, open + 1, m[1] ?? "", args, out);
      }
      for (const m of text.matchAll(/\bop\.(create_table|add_column|create_foreign_key)\(/g)) {
        const open = m.index + m[0].length - 1, args = inside(text, open), list = positional(args);
        if (m[1] !== "create_foreign_key") { tableArguments("Alembic", src, open + 1, unquote(list[0]) ?? "", args, out); continue; }
        const o = options(args), [, from, to, columns, refs] = list;
        out.link("Alembic", src, m.index, unquote(from ?? o.get("source_table")), names(columns ?? o.get("local_cols")), unquote(to ?? o.get("referent_table")), names(refs ?? o.get("remote_cols")));
      }
      for (const m of text.matchAll(/\bbatch_alter_table\(\s*(["'])(\w+)\1[\s\S]*?:\n([\s\S]*?)(?=\n\S|\n\s*with\b|$)/g)) for (const k of (m[3] ?? "").matchAll(/\.create_foreign_key\(/g)) {
        const [, to, columns, refs] = positional(inside(m[3] ?? "", k.index + k[0].length - 1));
        out.link("Alembic", src, m.index, m[2], names(columns), unquote(to), names(refs));
      }
    }
    for (const src of files) for (const m of src.text.matchAll(/\b(\w+)(?:\.c)?\.(\w+)\s*==\s*(\w+)(?:\.c)?\.(\w+)\b(?!\s*\()/g)) {
      const [, a = "", x = "", b = "", y = ""] = m;
      if (out.models.has(a) && out.models.has(b)) out.compare(tool, src, m.index, [[[a, x], [b, y]]]);
    }
  },
};

export const django: Reader = {
  exts: [".py"], comments: "hash", hint: /\bmodels\.|django/,
  read(files, out) {
    for (const src of files) for (const c of classes(src.text)) {
      const fields = [...c.body.matchAll(/^[ \t]+(\w+)\s*(?::[^=\n]+)?=\s*(?:\w+\.)?(\w*(?:Field|ForeignKey|OneToOneField))\(/gm)];
      if (!fields.length || !/Model|models\.|Mixin|Base/.test(c.bases)) continue;
      const table = c.body.match(/\bclass\s+Meta\b[\s\S]*?\bdb_table\s*=\s*(["'])([^"']+)\1/)?.[2]?.replaceAll('"', "");
      out.model(c.name, table);
      for (const f of fields) {
        const [, prop = "", kind = ""] = f, args = inside(c.body, f.index + f[0].length - 1), o = options(args), column = unquote(o.get("db_column"));
        if (column) out.model(c.name, undefined, { [prop]: column });
        const first = positional(args)[0] ?? o.get("to"), name = lastPart(unquote(first) ?? first ?? ""), to = name === "self" ? c.name : /AUTH_USER_MODEL|get_user_model/.test(first ?? "") ? "auth_user" : name;
        const offset = c.offset + f.index + f[0].search(/\w/);
        if (/ForeignKey$|OneToOneField$/.test(kind)) out.link("Django", src, offset, c.name, [column ?? [`${prop}_id`, prop]], to, [unquote(o.get("to_field"))]);
        else if (kind === "ManyToManyField" && !o.has("through")) {
          const link = unquote(o.get("db_table")) ?? `${table ?? c.name}_${prop}`;
          if (to === c.name) continue;
          out.link("Django", src, offset, link, [`${c.name.toLowerCase()}_id`], c.name);
          out.link("Django", src, offset, link, [`${to.toLowerCase()}_id`], to);
        }
      }
    }
  },
};

export const peewee: Reader = {
  exts: [".py"], comments: "hash", hint: /\bForeignKeyField\b/,
  read(files, out) {
    for (const src of files) for (const c of classes(src.text)) {
      const table = c.body.match(/\bclass\s+Meta\b[\s\S]*?\b(?:table_name|db_table)\s*=\s*(["'])([^"']+)\1/)?.[2];
      const fields = [...c.body.matchAll(/^[ \t]+(\w+)\s*=\s*(?:\w+\.)?(\w*Field)\(/gm)];
      if (fields.length) out.model(c.name, table);
      for (const f of fields) {
        const [, prop = "", kind] = f, args = inside(c.body, f.index + f[0].length - 1), o = options(args), column = unquote(o.get("column_name") ?? o.get("db_column"));
        if (column) out.model(c.name, undefined, { [prop]: column });
        const to = unquote(positional(args)[0]) ?? positional(args)[0];
        if (kind === "ForeignKeyField") out.link("Peewee", src, c.offset + f.index + f[0].search(/\w/), c.name, [column ?? [`${snake(prop)}_id`, prop]], to === "self" ? c.name : to, [unquote(o.get("field")) ?? o.get("field")?.split(".")[1]]);
      }
    }
  },
};
