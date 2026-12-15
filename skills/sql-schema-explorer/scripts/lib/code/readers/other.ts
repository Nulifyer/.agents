// Models in PHP (Eloquent, Doctrine), Ruby (Active Record), Go (GORM, Bun), and Rust (Diesel, SeaORM), and dbdiagram files.
import { lastPart } from "../../lookup.ts";
import { modelKey, snake } from "../../names.ts";
import type { Findings, Reader, Source } from "../relations.ts";
import { docAbove, inside, options, splitTop, unquote } from "../text.ts";

/** `Author::class`, `'App\Models\Author'`, or `Author` -> `Author`. */
const phpClass = (s: string | undefined) => s?.replace(/::class$/, "").replace(/["']/g, "").split("\\").at(-1)?.trim();

export const eloquent: Reader = {
  exts: [".php"], comments: "c", hint: /\b(?:belongsTo|hasMany|hasOne|morph)\w*\s*\(/,
  read(files, out) {
    for (const src of files) for (const m of src.text.matchAll(/\bclass\s+(\w+)[^{]*\{/g)) {
      const name = m[1] ?? "", open = m.index + m[0].length - 1, body = inside(src.text, open);
      out.doc(name, docAbove(src.raw, m.index));
      out.model(name, body.match(/\$table\s*=\s*(["'])([^"']+)\1/)?.[2]);
      for (const f of body.matchAll(/\bfunction\s+(\w+)\s*\([^)]*\)[^{]*\{[^}]*?\$this\s*->\s*(belongsTo|hasOne|hasMany|belongsToMany|morphOne|morphMany)\s*\(/g)) {
        const [head, method = "", kind] = f, raw = splitTop(inside(body, f.index + head.length - 1)), named = options(raw.filter((a) => /^\w+\s*:(?!:)/.test(a)).join(","));
        const args = raw.filter((a) => !/^\w+\s*:(?!:)/.test(a)), to = phpClass(args[0] ?? named.get("related")), offset = open + 1 + f.index;
        const arg = (i: number, key: string) => unquote(args[i] ?? named.get(key));
        if (!to) continue;
        if (kind?.startsWith("morph")) out.poly(to, arg(1, "name"), name);
        else if (kind === "belongsTo") out.link("Eloquent", src, offset, name, [arg(1, "foreignKey") ?? `${snake(method)}_id`], to, [arg(2, "ownerKey")]);
        else if (kind !== "belongsToMany") out.link("Eloquent", src, offset, to, [arg(1, "foreignKey") ?? `${snake(name)}_id`], name, [arg(2, "localKey")]);
        else {
          const through = arg(1, "table") ?? phpClass(args[1]) ?? [snake(name), snake(to)].sort().join("_");
          out.link("Eloquent", src, offset, through, [arg(2, "foreignPivotKey") ?? `${snake(name)}_id`], name);
          out.link("Eloquent", src, offset, through, [arg(3, "relatedPivotKey") ?? `${snake(to)}_id`], to);
        }
      }
    }
  },
};

/** Doctrine attributes and docblock annotations; annotations are comments, so the raw text is read. */
export const doctrine: Reader = {
  exts: [".php"], comments: "none", hint: /\bORM\\|Doctrine/,
  read(files, out) {
    for (const src of files) {
      const cls = src.text.match(/^[ \t]*(?:(?:final|abstract|readonly)\s+)*class\s+(\w+)/m), name = cls?.[1];
      if (!cls || !name || !/\bORM\\Entity\b|\bEntity\b/.test(src.text)) continue;
      const table = options(src.text.slice(0, cls.index).match(/\bTable\(([^)]*)\)/)?.[1]), given = unquote(table.get("name")), schema = unquote(table.get("schema"));
      out.model(name, given && `${schema ? `${schema}.` : ""}${given}`);
      let from = cls.index ?? 0;
      for (const p of src.text.matchAll(/\b(?:private|protected|public)\s+(?:readonly\s+)?([?\w\\|]+\s+)?\$(\w+)/g)) {
        if (p.index < from) continue;
        const head = src.text.slice(from, p.index), prop = p[2] ?? "";
        from = p.index + p[0].length;
        const args = (annotation: string) => { const at = head.search(new RegExp(`\\b${annotation}\\(`)); return at < 0 ? undefined : options(inside(head, head.indexOf("(", at)).replace(/\n\s*\*/g, "\n")); };
        const column = unquote(args("Column")?.get("name"));
        if (column) out.model(name, undefined, { [prop]: column });
        if (!/\b(?:ManyToOne|OneToOne)\b/.test(head)) continue;
        const relation = args("ManyToOne") ?? args("OneToOne"), join = args("JoinColumn");
        if (relation?.has("mappedBy")) continue;
        const to = phpClass(relation?.get("targetEntity")) ?? phpClass(p[1]?.replace(/[?\s]/g, ""));
        out.link("Doctrine", src, p.index, name, [unquote(join?.get("name")) ?? `${snake(prop)}_id`], to, [unquote(join?.get("referencedColumnName"))]);
      }
    }
  },
};

/** Ruby blocks that a line opens and an `end` at the same indent closes, outermost first. */
const rubyBlocks = (text: string, opening: string) => [...text.matchAll(new RegExp(`^([ \\t]*)${opening}`, "gm"))].map((m) => {
  const length = text.slice(m.index).search(new RegExp(`\\n${m[1]}end\\b`));
  return { from: m.index, to: length < 0 ? text.length : m.index + length, name: m[2] ?? "" };
});
const innermost = <T extends { from: number; to: number }>(blocks: T[], at: number) => blocks.filter((b) => b.from <= at && at < b.to).at(-1);

export const activeRecord: Reader = {
  exts: [".rb"], comments: "hash", hint: /\b(?:belongs_to|has_many|has_one|has_and_belongs_to_many)\b/,
  read(files, out) {
    const tool = "Active Record";
    for (const src of files) {
      const { text } = src, classes = rubyBlocks(text, "class\\s+([\\w:]+)\\s*<\\s*(?!\\S*Serializer)[\\w:]+"), shared = rubyBlocks(text, "with_options\\s+([^\\n]*?)\\s*\\bdo\\b");
      const concern = text.match(/^[ \t]*module\s+([\w:]+)::\w+\s*$/m)?.[1]; // module Account::Associations holds relations of Account
      for (const c of classes) out.model(c.name.replaceAll("::", "."), text.slice(c.from, c.to).match(/\bself\.table_name\s*=\s*[:"']([\w.]+)/)?.[1], {}, c.name.replaceAll("::", ""));
      for (const m of text.matchAll(/^[ \t]*(belongs_to|has_many|has_one|has_and_belongs_to_many)\s*\(?\s*:(\w+)((?:[^\n]*,\s*\n)*[^\n]*)/gm)) {
        const path = innermost(classes, m.index)?.name ?? (/^[ \t]*included\s+do\b/m.test(text) ? concern : undefined), name = path?.split("::").at(-1), self = path?.replaceAll("::", ".");
        if (!path || !name || !self) continue;
        const [, kind, relation = "", rest = ""] = m;
        const o = options(`${innermost(shared, m.index)?.name ?? ""}, ${rest.replace(/^\s*,/, "").replace(/\)\s*$/, "").replace(/->.*?(?=,\s*\w+:|$)/, "")}`);
        if (o.has("polymorphic") || o.has("through")) continue;
        const to = unquote(o.get("class_name"))?.replace(/^::/, "").replaceAll("::", ".") ?? relation;
        if (o.has("as")) { out.poly(to, unquote(o.get("as")), self); continue; }
        const key = unquote(o.get("foreign_key")), primary = unquote(o.get("primary_key"));
        if (kind === "belongs_to") out.link(tool, src, m.index, self, [key ?? `${relation}_id`], to, [primary]);
        else if (kind !== "has_and_belongs_to_many") {
          const inverse = unquote(o.get("inverse_of")), usual = [inverse ?? name, name, path.replaceAll("::", "_")].map((n) => `${snake(n)}_id`);
          out.link(tool, src, m.index, to, [key ?? usual], self, [primary]);
        } else {
          const through = unquote(o.get("join_table")) ?? [`${snake(name)}s`, relation].sort().join("_");
          out.link(tool, src, m.index, through, [key ?? `${snake(name)}_id`], self);
          out.link(tool, src, m.index, through, [unquote(o.get("association_foreign_key")) ?? `${modelKey(relation)}_id`], to);
        }
      }
    }
  },
};

export const gorm: Reader = {
  exts: [".go"], comments: "c", hint: /\bgorm\b|\bbun:"/,
  read(files, out) {
    const fields = new Map<string, Set<string>>();
    const each = (read: (src: Source, name: string, field: string, type: string, tag: string, offset: number) => void) => {
      for (const src of files) for (const m of src.text.matchAll(/\btype\s+(\w+)\s+struct\s*\{/g)) {
        const open = m.index + m[0].length - 1;
        for (const f of inside(src.text, open).matchAll(/^[ \t]*(\w+)[ \t]+([\w*.[\]]+)[ \t]*(?:`([^`]*)`)?/gm)) read(src, m[1] ?? "", f[1] ?? "", f[2] ?? "", f[3] ?? "", open + 1 + f.index);
      }
    };
    each((_src, name, field) => { const known = fields.get(name); if (known) known.add(field); else fields.set(name, new Set([field])); });
    for (const src of files) for (const m of src.text.matchAll(/\bfunc\s*\(\s*(?:\w+\s+)?\*?(\w+)\s*\)\s*TableName\(\)\s*string\s*\{\s*return\s*"([^"]+)"/g)) out.model(m[1] ?? "", m[2]);
    for (const src of files) for (const m of src.text.matchAll(/\btype\s+(\w+)\s+struct\s*\{[^}]*?\bbun:"(?:[^"]*,)?table:([\w.]+)/g)) out.model(m[1] ?? "", m[2]);
    each((src, name, field, type, tag, offset) => {
      const bun = tag.match(/\bbun:"([^"]*)"/)?.[1], settings = new Map((tag.match(/\bgorm:"([^"]*)"/)?.[1] ?? "").split(";").map((s) => { const [k = "", ...v] = s.split(":"); return [k.trim().toLowerCase(), v.join(":")]; }));
      const column = settings.get("column") ?? bun?.match(/^\w+(?=,|$)/)?.[0];
      out.model(name, undefined, column ? { [field]: column } : {});
      const target = lastPart(type.replace(/[*[\]]/g, "")), owns = (model: string, f: string) => fields.get(model)?.has(f) ?? false;
      if (!fields.has(target)) return;
      const join = bun?.match(/\bjoin:(\w+)=(\w+)/);
      if (join) { if (/belongs-to/.test(bun ?? "")) out.link("Bun", src, offset, name, [join[1]], target, [join[2]]); else out.link("Bun", src, offset, target, [join[2]], name, [join[1]]); return; }
      const key = settings.get("foreignkey")?.split(","), refs = settings.get("references")?.split(","), through = settings.get("many2many");
      if (through) { out.link("GORM", src, offset, through, [`${snake(name)}_id`], name); out.link("GORM", src, offset, through, [`${snake(target)}_id`], target); return; }
      const own = key ?? [`${field}ID`, `${field}Id`].filter((f) => owns(name, f)).slice(0, 1), other = key ?? [`${name}ID`, `${name}Id`].filter((f) => owns(target, f)).slice(0, 1);
      if (!type.includes("[") && own.length && own.every((f) => owns(name, f))) out.link("GORM", src, offset, name, own, target, refs);
      else if (other.length && other.every((f) => owns(target, f))) out.link("GORM", src, offset, target, other, name, refs);
    });
  },
};

export const rust: Reader = {
  exts: [".rs"], comments: "none", hint: /\bjoinable!|\bsea_orm\b/,
  read(files, out) {
    for (const src of files) {
      for (const m of src.text.matchAll(/\bjoinable!\(\s*([\w:]+)\s*->\s*([\w:]+)\s*\(\s*(\w+)\s*\)\s*\)/g)) out.link("Diesel", src, m.index, m[1]?.split("::").at(-1), [m[3]], m[2]?.split("::").at(-1));
      // Each SeaORM entity is a module named after its file.
      const name = src.path.replace(/\\/g, "/").split("/").at(-1)?.replace(/\.rs$/, "") ?? "", table = src.text.match(/\bsea_orm\([^)]*\btable_name\s*=\s*"([^"]+)"/)?.[1];
      if (table) out.model(name, table);
      for (const m of src.text.matchAll(/\bsea_orm\(\s*belongs_to\s*=\s*"([^"]+)"([^\]]*)\)/g)) {
        const columns = (key: string) => [...(m[2]?.match(new RegExp(`\\b${key}\\s*=\\s*"([^"]+)"`))?.[1] ?? "").matchAll(/Column::(\w+)/g)].map(([, c]) => c);
        out.link("SeaORM", src, m.index, name, columns("from"), m[1]?.split("::").at(-2), columns("to"));
      }
    }
  },
};

export const dbdiagram: Reader = {
  exts: [".dbml"], comments: "c", hint: /^[ \t]*(?:Table|Ref)\b/im,
  read(files, out: Findings) {
    const name = (s: string) => s.replaceAll('"', "").trim();
    const side = (s: string): [string, string[]] => {
      const composite = s.match(/^(.*)\.\(([^)]*)\)$/), plain = name(s), dot = plain.lastIndexOf(".");
      return composite ? [name(composite[1] ?? ""), (composite[2] ?? "").split(",").map(name)] : [plain.slice(0, dot), [plain.slice(dot + 1)]];
    };
    const link = (src: Source, offset: number, left: string, op: string, right: string) => {
      const [a, b] = op === "<" ? [side(right), side(left)] : [side(left), side(right)];
      if (op !== "<>") out.link("DBML", src, offset, a[0], a[1], b[0], b[1]);
    };
    const END = String.raw`([\w."]+(?:\.\([^)]*\))?)`;
    for (const src of files) {
      for (const m of src.text.matchAll(new RegExp(String.raw`${END}\s*(<>|[<>-])\s*${END}`, "g"))) link(src, m.index, m[1] ?? "", m[2] ?? "", m[3] ?? "");
      for (const m of src.text.matchAll(/\bTable\s+([\w."]+)[^{\n]*\{/gi)) {
        const open = m.index + m[0].length - 1;
        for (const c of inside(src.text, open).matchAll(/^[ \t]*("[^"]+"|\w+)[^\n[]*\[[^\]\n]*\bref:\s*(<>|[<>-])\s*([\w."]+)/gm)) link(src, open + 1 + c.index, `${m[1]}.${c[1]}`, c[2] ?? "", c[3] ?? "");
      }
    }
  },
};
