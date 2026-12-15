// JavaScript and TypeScript models: Prisma, Drizzle, TypeORM, MikroORM, sequelize-typescript, Sequelize, and Objection.
import { lastPart } from "../../lookup.ts";
import type { Findings, Reader, Source } from "../relations.ts";
import { closing, docAbove, inside, members, options, splitTop, strings, unquote } from "../text.ts";

const SCRIPT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte"];
const list = (s: string | undefined) => (s === undefined ? [] : splitTop(s.trim().replace(/^\[([\s\S]*)\]$/, "$1")));
/** Property names in `[books.writer, books.depot]` or `[t.writer]`. */
const props = (s: string | undefined) => list(s).map(lastPart);
/** Name behind `() => Author`, `type => Author`, `'Author'`, `"Author"`, or `models.Author`. */
const target = (s: string | undefined) => {
  const name = unquote(s) ?? s?.trim().replace(/^(?:\(?[\w\s:]*\)?)\s*=>\s*/, "").trim();
  return name && /^[\w.]+$/.test(name) ? lastPart(name) : undefined;
};

export const prisma: Reader = {
  exts: [".prisma"], comments: "c", hint: /\bmodel\b/,
  read(files, out) {
    for (const src of files) for (const m of src.text.matchAll(/^[ \t]*model\s+(\w+)\s*\{/gm)) {
      const name = m[1] ?? "", open = m.index + m[0].length - 1, body = inside(src.text, open);
      out.doc(name, docAbove(src.raw, m.index));
      const schema = body.match(/@@schema\("([^"]+)"\)/)?.[1], table = body.match(/@@map\((?:name:\s*)?"([^"]+)"\)/)?.[1];
      out.model(name, table && `${schema ? `${schema}.` : ""}${table}`);
      for (const f of body.matchAll(/^[ \t]*(\w+)[ \t]+(\w+)[^\n]*$/gm)) {
        const [line, field = "", type] = f, column = line.match(/(?<!@)@map\((?:name:\s*)?"([^"]+)"\)/)?.[1];
        if (column) out.model(name, undefined, { [field]: column });
        const at = line.indexOf("@relation(");
        if (at < 0) continue;
        const o = options(inside(line, at + 9));
        out.link("Prisma", src, open + 1 + f.index, name, list(o.get("fields")), type, list(o.get("references")));
      }
    }
  },
};

const TABLE_CALL = /\b(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*(?:\w+\s*\.\s*)?(?:\w*[tT]able|\w*TableCreator|createTable)\s*\(\s*(['"`])([^'"`]+)\2\s*,\s*(?:\(?\w*\)?\s*=>\s*\(?\s*)?\{/g;
export const drizzle: Reader = {
  exts: SCRIPT, comments: "c", hint: /drizzle|\b(?:pg|mysql|sqlite|mssql|singlestore)Table\b/,
  read(files, out) {
    for (const src of files) for (const m of src.text.matchAll(TABLE_CALL)) {
      const name = m[1] ?? "", open = m.index + m[0].length - 1, body = inside(src.text, open);
      out.model(name, m[3]);
      for (const part of splitTop(body)) {
        const [, prop = "", value = ""] = part.match(/^["']?(\w+)["']?\s*:\s*([\s\S]+)$/) ?? [], column = value.match(/^[\w.]+\(\s*(["'`])([^"'`]+)\1/)?.[2];
        if (column) out.model(name, undefined, { [prop]: column });
        const ref = value.match(/\.references\(\s*\(\)\s*(?::\s*\w+)?\s*=>\s*(\w+)\.(\w+)/);
        if (ref) out.link("Drizzle", src, open + 1 + Math.max(0, body.indexOf(part)), name, [prop], ref[1], [ref[2]]);
      }
      const callEnd = closing(src.text, src.text.indexOf("(", m.index + m[0].indexOf(m[3] ?? "") - 3)), rest = src.text.slice(open, callEnd);
      for (const f of rest.matchAll(/\bforeignKey\(\s*\{/g)) {
        const o = options(inside(rest, f.index + f[0].length - 1));
        out.link("Drizzle", src, open + f.index, name, props(o.get("columns")), list(o.get("foreignColumns"))[0]?.replace(/\..*$/, "") === "table" ? name : list(o.get("foreignColumns"))[0]?.split(".")[0], props(o.get("foreignColumns")));
      }
    }
    for (const src of files) {
      for (const m of src.text.matchAll(/\bone\(\s*(\w+)\s*,\s*\{/g)) {
        const o = options(inside(src.text, m.index + m[0].length - 1)), fields = list(o.get("fields"));
        if (fields.length) out.link("Drizzle", src, m.index, fields[0]?.split(".")[0], fields.map(lastPart), m[1], props(o.get("references")));
      }
      for (const m of src.text.matchAll(/\beq\(\s*(\w+)\.(\w+)\s*,\s*(\w+)\.(\w+)\s*\)/g)) {
        const [, a = "", x = "", b = "", y = ""] = m;
        if (out.models.has(a) && out.models.has(b)) out.compare("Drizzle", src, m.index, [[[a, x], [b, y]]]);
      }
    }
  },
};

/** TypeORM, MikroORM, and sequelize-typescript share the decorator form. */
export const decorators: Reader = {
  exts: [".ts", ".tsx", ".js", ".mts"], comments: "c", hint: /@(?:Entity|Table)\b/,
  read(files, out) {
    for (const src of files) {
      const tool = /mikro-orm/.test(src.text) ? "MikroORM" : /sequelize/.test(src.text) ? "Sequelize" : "TypeORM";
      for (const m of src.text.matchAll(/@(?:Entity|Table)\s*(\()?/g)) {
        const end = m[1] ? closing(src.text, m.index + m[0].length - 1) : m.index + m[0].length;
        const args = m[1] ? src.text.slice(m.index + m[0].length, end) : "", decl = /^[\s\S]{0,600}?\bclass\s+(\w+)[^{]*\{/.exec(src.text.slice(end));
        if (!decl) continue;
        const name = decl[1] ?? "", open = end + decl[0].length - 1, o = options(splitTop(args).find((a) => a.startsWith("{")));
        const given = unquote(splitTop(args)[0]) ?? unquote(o.get("name") ?? o.get("tableName")), schema = unquote(o.get("schema"));
        out.model(name, given && `${schema ? `${schema}.` : ""}${given}`);
        out.doc(name, docAbove(src.raw, m.index));
        for (const member of members(inside(src.text, open))) {
          const prop = member.text.match(/(\w+)\s*[!?]?\s*(?::|$)/)?.[1], type = member.text.match(/:\s*(?:Rel<|Ref<|Relation<)?\s*(\w+)/)?.[1];
          const find = (...names: string[]) => member.decorators.find((d) => names.includes(d.name))?.args;
          if (!prop) continue;
          const object = (s: string | undefined) => options(splitTop(s ?? "").find((a) => a.startsWith("{")));
          const column = find("Column", "PrimaryColumn", "PrimaryGeneratedColumn", "Property", "PrimaryKey"), o = object(column);
          const named = unquote(o.get("name") ?? o.get("fieldName") ?? o.get("field"));
          if (named) out.model(name, undefined, { [prop]: named });
          const link = (from: string | undefined, fk: (string | string[] | undefined)[], to: string | undefined, refs?: (string | undefined)[]) => out.link(tool, src, open + 1 + member.offset, from, fk, to, refs);
          const key = find("ForeignKey");
          if (key !== undefined) link(name, [prop], target(key));
          const one = find("ManyToOne", "OneToOne", "BelongsTo"), join = find("JoinColumn", "JoinColumns");
          if (one !== undefined) {
            const [first, second] = splitTop(one), given = object(one), to = target(first?.startsWith("{") ? given.get("entity") : first) ?? type;
            const own = unquote(given.get("joinColumn") ?? given.get("fieldName") ?? given.get("foreignKey")) ?? (find("BelongsTo") === undefined ? undefined : unquote(second));
            const joins = list(join).map((j) => options(j)), refs = joins.map((j) => unquote(j.get("referencedColumnName")));
            if (joins.length > 1) link(name, joins.map((j) => unquote(j.get("name"))), to, refs);
            else if (own || join !== undefined || (find("ManyToOne") !== undefined && key === undefined)) link(name, [[unquote(joins[0]?.get("name")) ?? own ?? "", `${prop}Id`, `${prop}_id`]], to, refs[0] ? refs : undefined);
          }
          const table = options(find("JoinTable")), through = unquote(table.get("name"));
          if (through) {
            const side = (option: string, to: string | undefined) => { const o = options(table.get(option)); link(through, [unquote(o.get("name"))], to, o.has("referencedColumnName") ? [unquote(o.get("referencedColumnName"))] : undefined); };
            side("joinColumn", name);
            side("inverseJoinColumn", target(splitTop(find("ManyToMany") ?? "")[0]) ?? type);
          }
        }
      }
    }
  },
};

export const sequelize: Reader = {
  exts: SCRIPT, comments: "c", hint: /sequelize|queryInterface|\.(?:belongsTo|hasMany|hasOne)\(/i,
  read(files, out) {
    const tool = "Sequelize";
    const columns = (src: Source, offset: number, owner: string, body: string) => {
      for (const part of splitTop(body)) {
        const [, prop = "", value = ""] = part.match(/^["']?(\w+)["']?\s*:\s*(\{[\s\S]+)$/) ?? [], o = options(value), field = unquote(o.get("field"));
        if (field) out.model(owner, undefined, { [prop]: field });
        const ref = options(o.get("references")), model = ref.get("model");
        if (model) out.link(tool, src, offset + Math.max(0, body.indexOf(part)), owner, [prop], target(model) ?? unquote(options(model).get("tableName")), [unquote(ref.get("key"))]);
      }
    };
    for (const src of files) {
      const { text } = src;
      for (const m of text.matchAll(/(?:(\w+)\s*=\s*)?(?:(\w+)\.(init)|\w+\.define)\s*\(/g)) {
        const open = m.index + m[0].length - 1, args = splitTop(inside(text, open)), given = unquote(args[0]);
        const name = m[3] ? m[2] : m[1] ?? given, body = args.find((a) => a.startsWith("{")), o = options(m[3] ? args[1] : args[2]);
        if (!name || !body) continue;
        const schema = unquote(o.get("schema")), table = unquote(o.get("tableName")) ?? (o.get("freezeTableName") === "true" ? given : undefined);
        for (const alias of new Set([name, given ?? name])) {
          out.model(alias, table && `${schema ? `${schema}.` : ""}${table}`);
          for (const part of splitTop(body.slice(1, -1))) { const [, prop, value] = part.match(/^["']?(\w+)["']?\s*:\s*(\{[\s\S]+)$/) ?? [], field = unquote(options(value).get("field")); if (prop && field) out.model(alias, undefined, { [prop]: field }); }
        }
        columns(src, text.indexOf(body, open) + 1, name, body.slice(1, -1));
      }
      for (const m of text.matchAll(/([\w.]+)\.(belongsTo|hasMany|hasOne|belongsToMany)\(\s*([\w.]+)\s*(,\s*\{)?/g)) {
        const self = lastPart(m[1] ?? ""), other = lastPart(m[3] ?? ""), o = options(m[4] ? inside(text, m.index + m[0].length - 1) : "");
        const key = (name: string) => { const v = o.get(name); return unquote(v) ?? unquote(options(v).get("name")) ?? unquote(options(v).get("field")); };
        const as = unquote(o.get("as"));
        if (m[2] === "belongsTo") out.link(tool, src, m.index, self, [[key("foreignKey") ?? `${as ?? other}Id`, `${other}Id`]], other, [unquote(o.get("targetKey"))]);
        else if (m[2] !== "belongsToMany") out.link(tool, src, m.index, other, [[key("foreignKey") ?? `${self}Id`]], self, [unquote(o.get("sourceKey"))]);
        else { const through = target(o.get("through")) ?? target(options(o.get("through")).get("model")); out.link(tool, src, m.index, through, [[key("foreignKey") ?? `${self}Id`]], self); out.link(tool, src, m.index, through, [[key("otherKey") ?? `${other}Id`]], other); }
      }
      for (const m of text.matchAll(/\b(?:queryInterface|qi)\.(createTable|addColumn|addConstraint)\(/g)) {
        const open = m.index + m[0].length - 1, args = splitTop(inside(text, open)), table = unquote(args[0]) ?? unquote(options(args[0]).get("tableName"));
        if (!table) continue;
        if (m[1] === "createTable" && args[1]?.startsWith("{")) columns(src, text.indexOf(args[1], open) + 1, table, args[1].slice(1, -1));
        else if (m[1] === "addColumn") columns(src, m.index, table, `${unquote(args[1])}: ${args[2]}`);
        else { const o = options(args.find((a) => a.startsWith("{"))), ref = options(o.get("references")); out.link(tool, src, m.index, table, strings(o.get("fields") ?? args[1]), unquote(ref.get("table")), [unquote(ref.get("field"))]); }
      }
    }
  },
};

export const objection: Reader = {
  exts: SCRIPT, comments: "c", hint: /\btableName\b/,
  read(files, out: Findings) {
    for (const src of files) for (const m of src.text.matchAll(/\bjoin\s*:\s*\{/g)) {
      const o = options(inside(src.text, m.index + m[0].length - 1)), through = options(o.get("through"));
      const side = (s: string | undefined): [string, string] | undefined => { const t = unquote(s), dot = t?.lastIndexOf(".") ?? -1; return t && dot > 0 ? [t.slice(0, dot), t.slice(dot + 1)] : undefined; };
      const compare = (a: string | undefined, b: string | undefined) => { const x = side(a), y = side(b); if (x && y) out.compare("Objection", src, m.index, [[x, y]]); };
      if (through.size) { compare(o.get("from"), through.get("from")); compare(through.get("to"), o.get("to")); }
      else compare(o.get("from"), o.get("to"));
    }
    for (const src of files) for (const m of src.text.matchAll(/\bclass\s+(\w+)[^{]*\{/g)) {
      const table = inside(src.text, m.index + m[0].length - 1).match(/\bstatic\s+(?:get\s+)?tableName\s*(?:\(\)\s*(?::\s*\w+\s*)?\{\s*return|(?::\s*\w+\s*)?=)\s*(["'`])([^"'`]+)\1/)?.[2];
      if (table) out.model(m[1] ?? "", table);
    }
  },
};
