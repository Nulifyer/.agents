// .NET models and queries: Entity Framework attributes, conventions, fluent mapping, snapshots and migrations, LINQ joins,
// linq2db, ServiceStack, Fluent NHibernate, and FluentMigrator. SqlLinqer has its own extractor.
import { lastPart } from "../../lookup.ts";
import type { Findings, Reader, Source } from "../relations.ts";
import { closing, docAbove, firstString, inside, options, splitTop, strings } from "../text.ts";

const EF = "Entity Framework";
const COLLECTION = /^(?:[\w.]*\.)?(?:List|IList|IEnumerable|ICollection|IReadOnlyList|IReadOnlyCollection|HashSet|ISet|Collection|EntitySet|DbSet|IDbSet|ITable|Table)<\s*([\w.]+)\s*>\??$/;
const ATTRIBUTES = String.raw`((?:\[[^\[\]]*(?:\[[^\[\]]*\][^\[\]]*)*\]\s*)*)`;
const CLASS = new RegExp(String.raw`${ATTRIBUTES}(?:(?:public|internal|private|protected|abstract|sealed|partial|static)\s+)*(?:class|record)\s+(\w+)(?:<[^>{]*>)?([^{;]*)\{`, "g");
const PROPERTY = new RegExp(String.raw`${ATTRIBUTES}(?:(?:public|protected|internal|virtual|override|new|required)\s+)+([\w.]+(?:<[^;{}=()]*?>)?(?:\[\])?\??)\s+(\w+)\s*(?:\{\s*(?:(?:private|protected|internal)\s+)*(?:get|set|init)\b|=>)`, "g");

interface Property { name: string; type: string; attributes: Map<string, string>; offset: number }
interface Class { name: string; bases: string[]; attributes: Map<string, string>; properties: Property[]; body: string; offset: number; src: Source }

const attributesOf = (block: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const m of block.matchAll(/\[/g)) for (const part of splitTop(inside(block, m.index))) {
    const [, name, args = ""] = part.match(/^([\w.]+)\s*(?:\(([\s\S]*)\))?$/) ?? [];
    if (name) out.set(lastPart(name).replace(/Attribute$/, ""), args);
  }
  return out;
};
/** `nameof(A.B)`, `typeof(B)`, `"B"` -> `B`. */
const symbol = (arg: string | undefined) => {
  const name = arg?.match(/^\s*(?:nameof|typeof)\(\s*([\w.]+)\s*\)\s*$/)?.[1];
  return name ? lastPart(name) : firstString(arg);
};
/** The argument called `name`, or the positional one at `index`. */
const argument = (args: string | undefined, name: string, index = -1) => {
  const list = splitTop(args ?? "");
  return list.find((a) => new RegExp(`^${name}\\s*[=:]`, "i").test(a))?.replace(/^\w+\s*[=:]\s*/, "") ?? list.filter((a) => !/^\w+\s*[=:](?![=:])/.test(a))[index];
};
/** Members that a key expression selects, by position: `x => x.A`, `x => new { x.A, x.B }`, `"A", "B"`, or `nameof(X.A)`. Other values are undefined. */
const keyMembers = (args: string | undefined): (string | undefined)[] => {
  if (!args) return [];
  const body = args.replace(/^\s*\(?\s*\w+\s*\)?\s*=>\s*/, "").trim();
  const list = body.match(/^new\s*(?:\w+\s*)?[{[(]([\s\S]*)[}\])]/)?.[1];
  return splitTop(list ?? body).map((x) => symbol(x) ?? x.match(/(?:^|=\s*)\(?(?:\([\w.?]+\))?\s*\w+\.(\w+)(?:\.Value)?\)?!?$/)?.[1]);
};
const properties = (args: string | undefined): string[] => keyMembers(args).flatMap((x) => x ?? []);
const itemType = (type: string) => lastPart((type.match(COLLECTION)?.[1] ?? type.replace(/\[\]$/, "")).replace(/\?$/, ""));

function readClasses(src: Source): Class[] {
  const out: Class[] = [];
  for (const m of src.text.matchAll(CLASS)) {
    const open = m.index + m[0].length - 1, body = inside(src.text, open), [, attributes = "", name = "", heritage = ""] = m;
    const found = [...body.matchAll(PROPERTY)].map((p): Property => ({ name: p[3] ?? "", type: p[2] ?? "", attributes: attributesOf(p[1] ?? ""), offset: open + 1 + p.index + (p[1]?.length ?? 0) }));
    out.push({ name, bases: splitTop(heritage.replace(/^\s*(?:\([^)]*\))?\s*:/, "").replace(/<[^<>]*>/g, "")).map((b) => lastPart(b.trim())), attributes: attributesOf(attributes), properties: found, body, offset: m.index + attributes.length, src });
  }
  return out;
}

/** Calls in a fluent chain, in order: `.HasOne(x => x.A).WithMany()` -> [HasOne, x => x.A], [WithMany, ""]. Generic arguments come first. */
function calls(chain: string): { name: string; generic: string; args: string }[] {
  const out: { name: string; generic: string; args: string }[] = [];
  const re = /\.(\w+)\s*(?:<([^<>()]*)>)?\s*\(/g;
  for (let m = re.exec(chain); m; m = re.exec(chain)) {
    const open = m.index + m[0].length - 1;
    out.push({ name: m[1] ?? "", generic: m[2] ?? "", args: inside(chain, open) });
    re.lastIndex = closing(chain, open);
  }
  return out;
}

function read(files: Source[], out: Findings): void {
  const classes = new Map<string, Class>(), sets = new Map<string, string>(), entities = new Set<string>();
  for (const src of files) for (const c of readClasses(src)) {
    const known = classes.get(c.name);
    if (known) known.properties.push(...c.properties); // partial classes
    else classes.set(c.name, c);
    for (const p of c.properties) if (/^(?:I?DbSet|ITable|Table|IQueryable)</.test(lastPart(p.type.replace(/<.*/, "<"))) || /\b(?:I?DbSet|ITable|Table)</.test(p.type)) {
      sets.set(p.name, itemType(p.type));
      entities.add(itemType(p.type));
      out.model(itemType(p.type), undefined, {}, p.name); // the default table name in EF Core
    }
    if (["Table", "TableName", "Alias"].some((a) => c.attributes.has(a))) entities.add(c.name);
  }
  const propertiesOf = (name: string, depth = 0): Property[] => {
    const c = classes.get(name);
    return c ? [...c.properties, ...(depth < 5 ? c.bases.flatMap((b) => propertiesOf(b, depth + 1)) : [])] : [];
  };
  const typeOf = (owner: string, member: string | undefined) => {
    const type = propertiesOf(owner).find((p) => p.name === member)?.type;
    return type && itemType(type);
  };
  const keysOf = (name: string) => propertiesOf(name).filter((p) => p.attributes.has("Key") || p.attributes.has("PrimaryKey")).map((p) => p.name);

  // Fluent mapping: each scope maps one entity.
  const configured = new Set<string>(); // "Type.Navigation" with an explicit foreign key
  const scope = (entity: string, text: string, src: Source, offset: number) => {
    entities.add(entity);
    let at = 0;
    for (const statement of splitTop(text, ";")) {
      const start = Math.max(text.indexOf(statement, at), at), site = offset + start;
      at = start + statement.length;
      const chain = calls(statement), call = (name: string) => chain.find((c) => c.name === name);
      const table = call("ToTable"), schema = table && strings(table.args)[1];
      if (table && firstString(table.args)) out.model(entity, `${schema ? `${schema}.` : ""}${firstString(table.args)}`);
      const property = call("Property"), column = firstString(call("HasColumnName")?.args);
      const [name] = properties(property?.args);
      if (name && column) out.model(entity, undefined, { [name]: column });
      const start1 = call("HasOne") ?? call("HasRequired") ?? call("HasOptional"), start2 = call("HasMany"), key = call("HasForeignKey"), begin = start1 ?? start2;
      if (!begin) continue;
      const [nav] = properties(begin.args), other = begin.generic ? lastPart(begin.generic) : /^\s*"/.test(begin.args) ? lastPart(firstString(begin.args) ?? "") : typeOf(entity, nav);
      if (!key || !other) continue;
      const own = lastPart(key.generic.split(",")[0] ?? "");
      const [from, to] = start2 || own === other ? [other, entity] : [entity, other];
      const fk = strings(key.args).filter((s) => lastPart(s) !== from || /^\w+$/.test(s) && propertiesOf(from).some((p) => p.name === s));
      const principal = properties(call("HasPrincipalKey")?.args), keys = principal.length ? principal : keysOf(to);
      const columns = /^\s*"/.test(key.args) ? fk : properties(key.args);
      if (nav) configured.add(`${entity}.${nav}`);
      const inverse = properties((call("WithMany") ?? call("WithOne"))?.args)[0] ?? firstString((call("WithMany") ?? call("WithOne"))?.args);
      if (inverse) configured.add(`${other}.${inverse}`);
      out.link(EF, src, site + Math.max(0, statement.search(/\.Has(?:One|Many|Required|Optional)\b/)), from, columns, to, keys.length === columns.length ? keys : undefined);
    }
  };
  for (const src of files) {
    for (const m of src.text.matchAll(/\bEntity\s*(?:<\s*([\w.]+)\s*>\s*)?\(/g)) {
      const open = m.index + m[0].length - 1, args = inside(src.text, open), end = closing(src.text, open);
      const entity = lastPart(m[1] ?? firstString(args) ?? "");
      if (!entity) continue;
      const lambda = args.indexOf("=>"), brace = lambda < 0 ? -1 : args.indexOf("{", lambda);
      if (brace >= 0) scope(entity, inside(args, brace), src, open + 2 + brace);
      else if (lambda >= 0) scope(entity, args.slice(lambda + 2), src, open + 3 + lambda);
      const tail = splitTop(src.text.slice(end + 1, end + 4000), ";")[0] ?? "";
      if (tail.startsWith(".")) scope(entity, tail, src, end + 1);
    }
    for (const m of src.text.matchAll(/:\s*(?:IEntityTypeConfiguration|EntityTypeConfiguration)<\s*([\w.]+)\s*>[^{]*\{/g)) {
      const open = m.index + m[0].length - 1, body = inside(src.text, open), method = /\)\s*\{/.exec(body);
      if (method) { const brace = method.index + method[0].length - 1; scope(lastPart(m[1] ?? ""), inside(body, brace), src, open + 2 + brace); }
    }
  }

  // Attributes and conventions.
  for (let grew = true; grew; ) { // entities are also found through navigations of known entities
    grew = false;
    for (const name of [...entities]) for (const p of propertiesOf(name)) {
      const type = itemType(p.type);
      if (classes.has(type) && !entities.has(type) && !classes.get(type)?.attributes.has("SqlTable") && propertiesOf(type).some((x) => !classes.has(itemType(x.type)))) { entities.add(type); grew = true; }
    }
  }
  for (const [name, c] of classes) {
    if (!entities.has(name) || c.attributes.has("SqlTable")) continue;
    const table = c.attributes.get("Table") ?? c.attributes.get("TableName") ?? c.attributes.get("Alias");
    const schema = symbol(argument(table, "Schema")), given = symbol(argument(table, "Name", 0));
    const members = propertiesOf(name), columns: Record<string, string> = {};
    for (const p of members) {
      const column = symbol(argument(p.attributes.get("Column") ?? p.attributes.get("Alias"), "Name", 0));
      if (column && !out.models.get(name)?.columns[p.name]) columns[p.name] = column;
    }
    out.model(name, given && `${schema ? `${schema}.` : ""}${given}`, columns);
    out.doc(name, docAbove(c.src.raw, c.offset));
    const has = (member: string) => members.some((p) => p.name.toLowerCase() === member.toLowerCase());
    for (const p of members) {
      const target = itemType(p.type), many = COLLECTION.test(p.type), offset = p.offset, at = c.properties.includes(p) ? c.src : undefined;
      const link = (tool: string, from: string, fk: (string | string[] | undefined)[], to: string, keys?: (string | undefined)[]) => out.link(tool, at ?? c.src, at ? offset : c.offset, from, fk, to, keys);
      const explicit = symbol(argument(p.attributes.get("ForeignKey"), "Name", 0)), keys = keysOf(target);
      const association = p.attributes.get("Association");
      if (association !== undefined) { // linq2db, LINQ to SQL
        const own = symbol(argument(association, "ThisKey"))?.split(","), other = symbol(argument(association, "OtherKey"))?.split(",");
        if (!own || !other) continue;
        if (many) link("linq2db", target, other, name, own); else link("linq2db", name, own, target, other);
        continue;
      }
      const references = p.attributes.get("References"); // ServiceStack.OrmLite
      if (references !== undefined || (explicit && /typeof/.test(p.attributes.get("ForeignKey") ?? ""))) { link("OrmLite", name, [p.name], symbol(references ?? p.attributes.get("ForeignKey")) ?? ""); continue; }
      if (explicit && !entities.has(target)) { // on the key property: names the navigation
        const type = typeOf(name, explicit), pk = type ? keysOf(type) : [];
        if (type) link(EF, name, [p.name], type, pk.length === 1 ? pk : undefined);
        configured.add(`${name}.${explicit}`);
        continue;
      }
      if (!entities.has(target) || configured.has(`${name}.${p.name}`)) continue;
      const own = explicit?.split(",").map((x) => x.trim());
      if (many) {
        if (own) { link(EF, target, own, name); continue; }
        const fk = [`${name}Id`, `${name}ID`, `${name}_id`].find((f) => propertiesOf(target).some((x) => x.name === f));
        if (fk) link(EF, target, [fk], name);
      } else if (own) link(EF, name, own, target, keys.length === own.length ? keys : undefined);
      else if (!members.some((x) => symbol(x.attributes.get("ForeignKey")) === p.name)) {
        const fk = [`${p.name}Id`, `${p.name}_id`, `${target}Id`, `${target}_id`].find(has);
        if (fk) link(EF, name, [fk], target, keys.length === 1 ? keys : undefined);
      }
    }
  }
  const source = (expression: string | undefined) => {
    const set = expression?.match(/\b(?:Set|Query|GetTable|From)<\s*([\w.]+)\s*>/)?.[1];
    const name = lastPart(set ?? expression?.replace(/\s+/g, "").replace(/(?:\.\w+\((?:[^()]|\([^()]*\))*\))+$/, "").replace(/\(\)$/, "") ?? "");
    return sets.get(name) ?? name;
  };
  for (const src of files) {
    readLinq(src, out, source);
    for (const m of src.text.matchAll(/:\s*ClassMap<\s*([\w.]+)\s*>[^{]*\{/g)) {
      const entity = lastPart(m[1] ?? ""), open = m.index + m[0].length - 1, body = inside(src.text, open);
      out.model(entity, firstString(body.match(/\bTable\(([^)]*)\)/)?.[1]));
      for (const r of body.matchAll(/\b(Map|Id|References|HasMany)\s*(?:<[^>]*>)?\(\s*\w+\s*=>\s*\w+\.(\w+)\s*(?:,\s*"([^"]+)")?\s*\)([^;]*);/g)) {
        const [, kind, member = "", given, chain = ""] = r, column = given ?? firstString(chain.match(/\.(?:KeyColumn|Column)\(([^)]*)\)/)?.[1]);
        const type = typeOf(entity, member), offset = open + 1 + r.index;
        if (kind === "References") out.link("NHibernate", src, offset, entity, [[column ?? `${member}_id`, `${member}Id`]], type);
        else if (kind === "HasMany") out.link("NHibernate", src, offset, type, [[column ?? `${entity}_id`, `${entity}Id`]], entity);
        else if (column) out.model(entity, undefined, { [member]: column });
      }
    }
    readMigrations(src, out);
  }
}

/** `join a in db.Authors on b.Writer equals a.Id`, `from a in db.Authors.Where(a => a.Id == b.Writer)`, and `.Join(inner, b => …, a => …)`. */
function readLinq(src: Source, out: Findings, source: (expression: string | undefined) => string): void {
  for (const m of src.text.matchAll(/\bfrom\s+(?:[\w.<>]+\s+)?(\w+)\s+in\s+([^\n;]+?)(?=\s*(?:\n|;|\)\s*;|\b(?:join|where|from|select|let|orderby|group)\b))/g)) {
    const query = splitTop(src.text.slice(m.index, m.index + 6000), ";")[0] ?? "";
    const range = new Map<string, string>();
    for (const [, name = "", from] of query.matchAll(/\b(?:from|join)\s+(?:[\w.<>]+\s+)?(\w+)\s+in\s+([\s\S]+?)(?=\s+(?:on|join|where|from|select|let|orderby|group)\b)/g)) if (!range.has(name)) range.set(name, source(from));
    const side = (expression: string): [string, string] | undefined => {
      const [, owner = "", column] = expression.trim().match(/^\(?(?:\([\w.?]+\))?\s*(\w+)\.(\w+)(?:\.Value)?\)?$/) ?? [], table = range.get(owner);
      return table && column ? [table, column] : undefined;
    };
    const members = (expression: string) => splitTop(expression.match(/^\s*new\s*\{([\s\S]*)\}\s*$/)?.[1] ?? expression).map((x) => side(x.replace(/^\w+\s*=(?!=)\s*/, "")));
    const pairUp = (a: string, b: string, offset: number) => {
      const left = members(a), right = members(b);
      out.compare("LINQ", src, m.index + offset, left.flatMap((l, i) => { const r = right[i]; return l && r ? [[l, r] as [typeof l, typeof r]] : []; }));
    };
    for (const j of query.matchAll(/\bon\s+(new\s*\{[^}]*\}|[^\s]+)\s+equals\s+(new\s*\{[^}]*\}|[\w.()?]+)/g)) pairUp(j[1] ?? "", j[2] ?? "", j.index);
    for (const j of query.matchAll(/\b(\w+\.\w+(?:\.Value)?)\s*==\s*(\w+\.\w+(?:\.Value)?)/g)) pairUp(j[1] ?? "", j[2] ?? "", j.index);
  }
  for (const m of src.text.matchAll(/\.(?:Group|Left)?Join\s*\(/g)) {
    // The outer source stands before the call, perhaps filtered: `db.Books.Where(…).Join(`.
    const before = src.text.slice(Math.max(0, m.index - 400), m.index).match(/[\w.]+(?:<[\w.]+>\(\))?(?:\s*\.(?:Where|AsNoTracking|AsQueryable|OrderBy)\((?:[^()]|\([^()]*\))*\))*\s*$/)?.[0];
    const [inner, outerKey, innerKey] = splitTop(inside(src.text, m.index + m[0].length - 1));
    const a = keyMembers(outerKey), b = keyMembers(innerKey), from = source(before), to = source(inner);
    if (!/=>/.test(outerKey ?? "") || !/=>/.test(innerKey ?? "")) continue;
    out.compare("LINQ", src, m.index, a.flatMap((x, i) => { const y = b[i]; return x && y ? [[[from, x], [to, y]] as [[string, string], [string, string]]] : []; }));
  }
}

/** EF migrations (`table.ForeignKey(...)`, `AddForeignKey(...)`) and FluentMigrator. */
function readMigrations(src: Source, out: Findings): void {
  for (const m of src.text.matchAll(/\b(AddForeignKey|CreateTable)\s*(?:<[^>]*>)?\(/g)) {
    const args = inside(src.text, m.index + m[0].length - 1), map = options(args);
    const keys = (o: Map<string, string>, one: string) => strings(o.get(one) ?? o.get(`${one}s`));
    if (m[1] === "AddForeignKey") {
      const refs = keys(map, "principalColumn");
      out.link("EF migrations", src, m.index, firstString(map.get("table")), keys(map, "column"), firstString(map.get("principalTable")), refs.length ? refs : undefined);
      continue;
    }
    const table = firstString(map.get("name") ?? args), props: Record<string, string> = {};
    for (const p of args.matchAll(/\b(\w+)\s*=\s*\w+\.Column<[^>]*>\(([^;]*?)\)/g)) { const name = firstString(options(p[2]).get("name")); if (p[1] && name) props[p[1]] = name; }
    for (const f of args.matchAll(/\.ForeignKey\s*\(/g)) {
      const o = options(inside(args, f.index + f[0].length - 1)), refs = keys(o, "principalColumn");
      out.link("EF migrations", src, m.index + m[0].length + f.index, table, properties(o.get("column") ?? o.get("columns")).map((p) => props[p] ?? p), firstString(o.get("principalTable")), refs.length ? refs : undefined);
    }
  }
  for (const m of src.text.matchAll(/\bForeignKey\([^)]*\)\s*(?=\.FromTable\()([^;]+);/g)) {
    const arg = (name: string) => firstString(m[1]?.match(new RegExp(`\\.${name}s?\\(([^)]*)\\)`))?.[1]);
    out.link("FluentMigrator", src, m.index, arg("FromTable"), [arg("ForeignColumn")], arg("ToTable"), [arg("PrimaryColumn")]);
  }
  for (const m of src.text.matchAll(/\b(?:Create|Alter)\.Table\(\s*"([^"]+)"\s*\)([^;]+);/g)) {
    let column: string | undefined;
    for (const c of calls(m[2] ?? "")) {
      const given = strings(c.args);
      if (/^(?:With|Add|Alter)Column$|WithColumn$/.test(c.name)) column = given[0];
      else if (c.name === "ForeignKey" && given.length >= 2) out.link("FluentMigrator", src, m.index, m[1], [column], given.at(-2), [given.at(-1)]);
    }
  }
}

export const dotnet: Reader = {
  exts: [".cs", ".razor", ".cshtml"], comments: "c", read,
  // Plain classes are needed too: a navigation's type may live in a file without any mapping.
  hint: /\bclass\b|\brecord\b|\bJoin\b|\bjoin\b|ForeignKey/,
};

const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
export const xmlAttributes = (tag: string): Map<string, string> => new Map([...tag.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map(([, k = "", v = ""]) => [k, decode(v)]));

/** LINQ to SQL designer files. */
export const linqToSql: Reader = {
  exts: [".dbml"], comments: "none", hint: /<Database\b/,
  read(files, out) {
    for (const src of files) for (const m of src.text.matchAll(/<Table\b([^>]*)>([\s\S]*?)<\/Table>/g)) {
      const [, head = "", body = ""] = m, type = xmlAttributes(body.match(/<Type\b([^>]*)>/)?.[1] ?? "").get("Name");
      if (!type) continue;
      out.model(type, xmlAttributes(head).get("Name"));
      for (const c of body.matchAll(/<Column\b([^>]*)>/g)) { const a = xmlAttributes(c[1] ?? ""), name = a.get("Name"), member = a.get("Member") ?? name; if (name && member) out.model(type, undefined, { [member]: name }); }
      for (const a of body.matchAll(/<Association\b([^>]*)>/g)) {
        const o = xmlAttributes(a[1] ?? ""), refs = o.get("OtherKey")?.split(",");
        if (o.get("IsForeignKey") === "true") out.link("LINQ to SQL", src, m.index + 1 + m[0].indexOf(a[0]), type, o.get("ThisKey")?.split(",") ?? [], o.get("Type"), refs);
      }
    }
  },
};
