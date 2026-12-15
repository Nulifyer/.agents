// Every model and query-builder reader, and the pass that feeds each one the files it understands.
import { getOrAdd } from "../../lookup.ts";
import { Findings, type Reader, type Source } from "../relations.ts";
import { blankComments, liner } from "../text.ts";
import { ddl, migrations, queryBuilders } from "./builders.ts";
import { dotnet, linqToSql } from "./dotnet.ts";
import { decorators, drizzle, objection, prisma, sequelize } from "./javascript.ts";
import { exposed, hibernateXml, jooq, jpa } from "./jvm.ts";
import { activeRecord, dbdiagram, doctrine, eloquent, gorm, rust } from "./other.ts";
import { django, peewee, sqlalchemy } from "./python.ts";

const READERS: Reader[] = [
  dotnet, linqToSql, prisma, drizzle, decorators, sequelize, objection, sqlalchemy, django, peewee, jpa, hibernateXml, exposed, jooq,
  eloquent, doctrine, activeRecord, gorm, rust, dbdiagram, queryBuilders, migrations, ddl,
];

/** Nobody writes models on lines this long: they are packed or generated, and slow to search. */
const PACKED_LINE = /[^\n]{3000,}/g;

export function readModels(input: { path: string; ext: string; text: string }[]): Findings[] {
  const files = input.map((f) => ({ ...f, text: f.text.replace(PACKED_LINE, (line) => " ".repeat(line.length)) }));
  const sources = new Map<string, Source>();
  const source = (f: (typeof files)[number], comments: Reader["comments"]): Source => {
    const style = comments === "c" && (f.ext === ".py" || f.ext === ".rb") ? "hash" : comments;
    return getOrAdd(sources, `${style}|${f.path}`, () => ({ path: f.path, ext: f.ext, raw: f.text, text: style === "none" ? f.text : blankComments(f.text, style), line: liner(f.text) }));
  };
  return READERS.flatMap((reader) => {
    const mine = files.filter((f) => reader.exts.includes(f.ext) && reader.hint.test(f.text));
    if (!mine.length) return [];
    const out = new Findings();
    reader.read(mine.map((f) => source(f, reader.comments)), out);
    return [out];
  });
}
