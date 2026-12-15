// Java and Kotlin models: JPA and Hibernate annotations, Hibernate mapping files, Exposed, and jOOQ conditions.
import { lastPart } from "../../lookup.ts";
import { snake } from "../../names.ts";
import type { Reader } from "../relations.ts";
import { closing, docAbove, inside, type Member, members, options, unquote } from "../text.ts";
import { xmlAttributes } from "./dotnet.ts";

const COLLECTION = /\b(?:\w*(?:List|Set|Collection|Iterable))<\s*(?:out\s+)?(\w+)\s*>/;
/** Bodies of nested `@JoinColumn(...)` annotations in an argument text. */
const joinColumns = (text: string | undefined) => [...(text ?? "").matchAll(/\bJoinColumn\s*\(/g)].map((m) => options(inside(text ?? "", m.index + m[0].length - 1)));

export const jpa: Reader = {
  exts: [".java", ".kt", ".groovy", ".scala"], comments: "c", hint: /@(?:Entity|Table|TableName|MappedSuperclass|JoinColumn)\b/,
  read(files, out) {
    for (const src of files) for (const m of src.text.matchAll(/\bclass\s+(\w+)/g)) {
      const name = m[1] ?? "", head = src.text.slice(Math.max(0, m.index - 1500), m.index).split(/[;}]\s*\n/).at(-1) ?? "";
      if (!/@(?:Entity|Table|TableName|MappedSuperclass)\b/.test(head)) continue;
      const at = head.search(/@Table(?:Name)?\s*\(/), args = at < 0 ? "" : inside(head, head.indexOf("(", at)), table = options(args);
      const given = unquote(table.get("name") ?? table.get("value")) ?? unquote(args), schema = unquote(table.get("schema"));
      out.model(name, given && `${schema ? `${schema}.` : ""}${given}`);
      out.doc(name, docAbove(src.raw, m.index));
      // A Kotlin primary constructor holds properties too.
      let from = m.index + m[0].length;
      const bodies: { text: string; offset: number }[] = [];
      for (let guard = 0; guard < 4 && from < src.text.length; guard++) {
        const open = from + src.text.slice(from).search(/[({]/);
        if (open < from) break;
        bodies.push({ text: inside(src.text, open), offset: open + 1 });
        if (src.text[open] === "{") break;
        from = closing(src.text, open) + 1;
      }
      for (const body of bodies) for (const member of members(body.text)) read(member, body.offset, name);
      function read(member: Member, offset: number, owner: string) {
        const find = (annotation: string) => member.decorators.find((d) => d.name === annotation)?.args;
        const kotlin = member.text.match(/\b(?:val|var)\s+(\w+)\s*:\s*([\w<>, ]+)/), getter = member.text.match(/([\w<>]+)\s+get(\w+)\s*\(/);
        const java = member.text.match(/([\w<>, .]+?)\s+(\w+)$/);
        const prop = kotlin?.[1] ?? (getter?.[2] ? getter[2].charAt(0).toLowerCase() + getter[2].slice(1) : java?.[2]), type = kotlin?.[2] ?? getter?.[1] ?? java?.[1] ?? "";
        if (!prop) return;
        const column = options(find("Column") ?? find("TableField") ?? find("TableId")), named = unquote(column.get("name") ?? column.get("value")) ?? unquote(find("TableField") ?? find("TableId"));
        if (named) out.model(owner, undefined, { [prop]: named });
        const item = type.match(COLLECTION)?.[1], single = lastPart(type.trim().split(/\s+/).at(-1)?.replace(/\W/g, "") ?? "");
        const target = (annotation: string) => options(find(annotation)).get("targetEntity")?.replace(/(?:\.|::)class.*/, "");
        const joins = find("JoinColumn") !== undefined ? [options(find("JoinColumn"))] : joinColumns(find("JoinColumns"));
        const keys = joins.map((j) => unquote(j.get("name"))), refs = joins.map((j) => unquote(j.get("referencedColumnName")));
        const link = (from: string | undefined, fk: (string | string[] | undefined)[], to: string | undefined, r?: (string | undefined)[]) => out.link("JPA", src, offset + member.offset, from, fk, to, r);
        if (find("ManyToOne") !== undefined || (find("OneToOne") !== undefined && !/mappedBy/.test(find("OneToOne") ?? ""))) {
          const to = target("ManyToOne") ?? target("OneToOne") ?? single;
          if (joins.length) link(owner, keys.map((k) => k ?? [`${snake(prop)}_id`, `${prop}Id`]), to, refs);
          else link(owner, [[`${snake(prop)}_id`, `${prop}Id`]], to);
        } else if (find("OneToMany") !== undefined && joins.length) link(target("OneToMany") ?? item, keys, owner, refs);
        const table = options(find("JoinTable")), through = unquote(table.get("name"));
        if (through) for (const [option, to] of [["joinColumns", owner], ["inverseJoinColumns", target("ManyToMany") ?? item]] as const) {
          const list = joinColumns(table.get(option));
          link(through, list.map((j) => unquote(j.get("name"))), to, list.map((j) => unquote(j.get("referencedColumnName"))));
        }
      }
    }
  },
};

export const hibernateXml: Reader = {
  exts: [".xml"], comments: "none", hint: /<hibernate-mapping\b/,
  read(files, out) {
    for (const src of files) for (const m of src.text.matchAll(/<class\b([^>]*)>([\s\S]*?)<\/class>/g)) {
      const head = xmlAttributes(m[1] ?? ""), name = lastPart(head.get("name")?.split(",")[0] ?? ""), body = m[2] ?? "";
      out.model(name, head.get("table"));
      for (const r of body.matchAll(/<(property|id|many-to-one)\b([^>]*)>(\s*<column\b([^>]*)>)?/g)) {
        const a = xmlAttributes(r[2] ?? ""), prop = a.get("name") ?? "", column = a.get("column") ?? xmlAttributes(r[4] ?? "").get("name");
        if (column && prop) out.model(name, undefined, { [prop]: column });
        if (r[1] === "many-to-one") out.link("Hibernate XML", src, m.index + m[0].indexOf(body) + r.index, name, [column ?? prop], lastPart(a.get("class")?.split(",")[0] ?? prop), [a.get("property-ref")]);
      }
    }
  },
};

export const exposed: Reader = {
  exts: [".kt"], comments: "c", hint: /\bexposed\b|:\s*(?:\w*Id)?Table\(/,
  read(files, out) {
    for (const src of files) for (const m of src.text.matchAll(/\bobject\s+(\w+)\s*:\s*\w*Table\w*(?:<[^>]*>)?\(([^)]*)\)\s*\{/g)) {
      const name = m[1] ?? "", open = m.index + m[0].length - 1;
      out.model(name, unquote(m[2]?.split(",")[0]?.replace(/^\s*name\s*=\s*/, "")));
      for (const p of inside(src.text, open).matchAll(/\bval\s+(\w+)[^=\n]*=\s*(\w+)\(\s*(?:"([^"]+)")?\s*,?\s*(\w+)?[^\n;]*/g)) {
        const [line, prop = "", call, column, to] = p, ref = line.match(/\.references\(\s*(\w+)\.(\w+)/);
        if (column) out.model(name, undefined, { [prop]: column });
        if (/^(?:opt)?reference$/i.test(call ?? "")) out.link("Exposed", src, open + 1 + p.index, name, [column ?? prop], to);
        else if (ref) out.link("Exposed", src, open + 1 + p.index, name, [prop], ref[1], [ref[2]]);
      }
    }
    for (const src of files) for (const m of src.text.matchAll(/\b(\w+)\.(\w+)\s+eq\s+(\w+)\.(\w+)/g)) {
      const [, a = "", x = "", b = "", y = ""] = m;
      if (out.models.has(a) && out.models.has(b)) out.compare("Exposed", src, m.index, [[[a, x], [b, y]]]);
    }
  },
};

/** `BOOKS.WRITER.eq(AUTHORS.ID)` and `.onKey(BOOKS.WRITER)` use generated names, which follow the database. */
export const jooq: Reader = {
  exts: [".java", ".kt", ".scala"], comments: "c", hint: /\bjooq\b/,
  read(files, out) {
    for (const src of files) {
      const aliases = new Map([...src.text.matchAll(/\b(\w+)\s*=\s*(?:\w+\.)?([A-Z][A-Z0-9_]*)\.as\(/g)].map(([, alias = "", table = ""]) => [alias, table]));
      for (const m of src.text.matchAll(/\b(\w+)\.([A-Z][A-Z0-9_]*)\.(?:eq|equal)\(\s*(\w+)\.([A-Z][A-Z0-9_]*)\s*\)/g)) {
        const [, a = "", x = "", b = "", y = ""] = m;
        out.compare("jOOQ", src, m.index, [[[aliases.get(a) ?? a, x], [aliases.get(b) ?? b, y]]]);
      }
    }
  },
};
