// Parquet schema from the file footer alone. Column statistics and key-value metadata values are skipped, never decoded.
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { MAX_NESTING, nestingError, readTarget, requireAccess, type PeekNode, type PeekResult, type RenderOptions } from "../lib/core.ts";
import { BINARY, BYTE, I32, LIST, STRUCT, ThriftError, type ThriftReader, thriftReader } from "../lib/thrift.ts";

export const PARQUET_MAGIC = "PAR1";
export const ENCRYPTED_MAGIC = "PARE";

const PHYSICAL = ["boolean", "int32", "int64", "int96", "float", "double", "byte_array", "fixed_len_byte_array"];
const CONVERTED: Record<number, string> = {
  0: "string", 1: "map", 2: "map_key_value", 3: "list", 4: "enum", 6: "date", 7: "time(millis,utc)", 8: "time(micros,utc)",
  9: "timestamp(millis,utc)", 10: "timestamp(micros,utc)", 11: "uint8", 12: "uint16", 13: "uint32", 14: "uint64",
  15: "int8", 16: "int16", 17: "int32", 18: "int64", 19: "json", 20: "bson", 21: "interval",
};
const TIME_UNITS: Record<number, string> = { 1: "millis", 2: "micros", 3: "nanos" };
/** LogicalType union members that carry no parameters worth printing, by field id. */
const PLAIN_LOGICAL: Record<number, string> = {
  1: "string", 2: "map", 3: "list", 4: "enum", 6: "date", 11: "null", 12: "json", 13: "bson", 14: "uuid", 15: "float16",
  16: "variant", 17: "geometry", 18: "geography",
};

type SchemaElement = {
  type?: number;
  typeLength?: number;
  repetition?: number;
  name: string;
  children: number;
  converted?: number;
  scale?: number;
  precision?: number;
  logical?: string;
};

/** Reads a struct, handing each field to `read`, which must consume it or return false to have it skipped. */
function eachField(reader: ThriftReader, read: (id: number, type: number) => boolean): void {
  let id = 0;
  for (;;) {
    const field = reader.field(id);
    if (!field) return;
    if (!read(field.id, field.type)) reader.skip(field.type);
    id = field.id;
  }
}

/** TimeUnit union and the UTC flag of a TIME or TIMESTAMP logical type. */
function timeType(reader: ThriftReader, word: string): string {
  let utc = false;
  let unit = "";
  eachField(reader, (id, type) => {
    if (id === 1 && type !== STRUCT) {
      utc = reader.bool(type);
      return true;
    }
    if (id === 2 && type === STRUCT) {
      eachField(reader, (unitId, unitType) => {
        if (unitType !== STRUCT) return false;
        unit = TIME_UNITS[unitId] ?? "unit";
        reader.skip(unitType);
        return true;
      });
      return true;
    }
    return false;
  });
  return `${word}(${[unit, utc ? "utc" : ""].filter(Boolean).join(",")})`;
}

function logicalType(reader: ThriftReader): string | undefined {
  let text: string | undefined;
  eachField(reader, (id, type) => {
    if (type !== STRUCT) return false;
    if (id === 5) {
      let scale = 0;
      let precision = 0;
      eachField(reader, (member, memberType) => {
        if (memberType !== I32) return false;
        if (member === 1) scale = reader.i32();
        else if (member === 2) precision = reader.i32();
        else return false;
        return true;
      });
      text = `decimal(${precision},${scale})`;
      return true;
    }
    if (id === 7 || id === 8) {
      text = timeType(reader, id === 7 ? "time" : "timestamp");
      return true;
    }
    if (id === 10) {
      let width = 0;
      let signed = true;
      eachField(reader, (member, memberType) => {
        if (member === 1 && memberType === BYTE) width = reader.i8();
        else if (member === 1 && memberType === I32) width = reader.i32();
        else if (member === 2 && memberType !== STRUCT) signed = reader.bool(memberType);
        else return false;
        return true;
      });
      text = `${signed ? "int" : "uint"}${width}`;
      return true;
    }
    text = PLAIN_LOGICAL[id];
    return false;
  });
  return text;
}

function schemaElement(reader: ThriftReader): SchemaElement {
  const element: SchemaElement = { name: "", children: 0 };
  eachField(reader, (id, type) => {
    if (type === I32 && [1, 2, 3, 5, 6, 7, 8].includes(id)) {
      const value = reader.i32();
      if (id === 1) element.type = value;
      else if (id === 2) element.typeLength = value;
      else if (id === 3) element.repetition = value;
      else if (id === 5) element.children = value;
      else if (id === 6) element.converted = value;
      else if (id === 7) element.scale = value;
      else element.precision = value;
      return true;
    }
    if (id === 4 && type === BINARY) {
      element.name = reader.string();
      return true;
    }
    if (id === 10 && type === STRUCT) {
      element.logical = logicalType(reader);
      return true;
    }
    return false;
  });
  return element;
}

type Footer = { schema: SchemaElement[]; rowGroups: number; keys: string[]; createdBy?: string; encryptedColumns: boolean };

function readFooter(bytes: Uint8Array): Footer {
  const reader = thriftReader(bytes);
  const footer: Footer = { schema: [], rowGroups: 0, keys: [], encryptedColumns: false };
  eachField(reader, (id, type) => {
    if ((id === 2 || id === 4 || id === 5) && type === LIST) {
      const { type: elementType, size } = reader.list();
      for (let index = 0; index < size; index++) {
        if (elementType !== STRUCT) reader.skip(elementType);
        else if (id === 2) footer.schema.push(schemaElement(reader));
        else if (id === 4) reader.skip(STRUCT);
        else {
          // KeyValue: the key is read, the value is skipped without decoding.
          eachField(reader, (member, memberType) => {
            if (member !== 1 || memberType !== BINARY) return false;
            footer.keys.push(reader.string());
            return true;
          });
        }
      }
      if (id === 4) footer.rowGroups = size;
      return true;
    }
    if (id === 6 && type === BINARY) {
      footer.createdBy = reader.string();
      return true;
    }
    if (id === 8 && type === STRUCT) footer.encryptedColumns = true;
    return false;
  });
  return footer;
}

function typeText(element: SchemaElement): string {
  const physical = element.type === undefined ? "group" : PHYSICAL[element.type] ?? `type${element.type}`;
  const base = element.type === 7 && element.typeLength !== undefined ? `${physical}(${element.typeLength})` : physical;
  let annotation = element.logical;
  if (!annotation && element.converted !== undefined) {
    annotation = element.converted === 5 ? `decimal(${element.precision ?? 0},${element.scale ?? 0})` : CONVERTED[element.converted];
  }
  // A LIST or MAP group prints as list or map, as the annotation says what the group is.
  const text = element.type === undefined && annotation ? annotation : [base, annotation].filter(Boolean).join(" ");
  return element.repetition === 2 ? `${text}[]` : text;
}

/** Rebuilds the tree from the depth-first schema list, where each group gives its number of children. */
function schemaNodes(schema: SchemaElement[]): { nodes: PeekNode[]; complete: boolean } {
  let index = 1;
  const build = (count: number, depth: number): PeekNode[] => {
    if (depth > MAX_NESTING) throw nestingError();
    const nodes: PeekNode[] = [];
    for (let child = 0; child < count && index < schema.length; child++) {
      const element = schema[index++] as SchemaElement;
      const node: PeekNode = { kind: "field", name: element.name, dataType: typeText(element) };
      if (element.repetition === 1) node.optional = true;
      if (element.children > 0) node.children = build(element.children, depth + 1);
      nodes.push(node);
    }
    return nodes;
  };
  const nodes = build(schema[0]?.children ?? 0, 0);
  return { nodes, complete: index === schema.length };
}

/** The footer's bytes: the last 8 bytes give its length and the magic, and the footer sits just before them. */
async function footerBytes(path: string, virtualName: string | undefined): Promise<{ footer: Uint8Array; magic: string; size: number }> {
  if (path === "-") {
    const { bytes } = await readTarget(path, virtualName);
    const tail = bytes.subarray(Math.max(0, bytes.length - 8));
    const length = tail.length === 8 ? Buffer.from(tail).readUInt32LE(0) : 0;
    const magic = Buffer.from(tail.subarray(4)).toString("latin1");
    checkTail(bytes.length, length, magic, virtualName ?? "stdin");
    return { footer: bytes.subarray(bytes.length - 8 - length, bytes.length - 8), magic, size: bytes.length };
  }
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const tail = Buffer.alloc(8);
    if (size >= 8) await file.read(tail, 0, 8, size - 8);
    const length = tail.readUInt32LE(0);
    const magic = tail.subarray(4).toString("latin1");
    checkTail(size, length, magic, basename(path));
    const footer = Buffer.alloc(length);
    await file.read(footer, 0, length, size - 8 - length);
    return { footer, magic, size };
  } finally {
    await file.close();
  }
}

function checkTail(size: number, length: number, magic: string, name: string): void {
  if (size < 12) throw new Error(`${name} is ${size} bytes, too short for Parquet: the file is truncated or not Parquet`);
  if (magic === ENCRYPTED_MAGIC) throw new Error(`${name} has an encrypted footer (PARE): its schema cannot be read without the footer key`);
  if (magic !== PARQUET_MAGIC) {
    throw new Error(`${name} does not end with PAR1, so its footer is missing: the file is truncated, still being written, or not Parquet. Re-copy it or let the writer finish`);
  }
  if (length === 0 || length > size - 12) {
    throw new Error(`${name} gives a footer length of ${length} bytes, which does not fit its ${size} bytes: the file is truncated or corrupt. Re-copy it or rewrite it`);
  }
}

export async function peekParquet(path: string, virtualName: string | undefined, options: RenderOptions): Promise<PeekResult> {
  requireAccess(options, "metadata", "parquet");
  const name = path === "-" ? virtualName ?? "stdin" : basename(path);
  const { footer: bytes } = await footerBytes(path, virtualName);
  let footer: Footer;
  try {
    footer = readFooter(bytes);
  } catch (error) {
    if (!(error instanceof ThriftError)) throw error;
    throw new Error(`${name}: the Parquet footer ${error.message} at byte ${error.offset} of ${bytes.length}; the file is corrupt or was cut short. Check that another Parquet reader opens it`);
  }
  if (footer.schema.length === 0) throw new Error(`${name}: the Parquet footer has no schema; the file is corrupt. Check that another Parquet reader opens it`);
  const { nodes, complete } = schemaNodes(footer.schema);
  const traits = [`row-groups=${footer.rowGroups}`, ...(footer.encryptedColumns ? ["encrypted-columns"] : [])];
  if (footer.createdBy) traits.push(`created-by=${footer.createdBy}`);
  const result: PeekNode[] = [{ kind: "file", traits }, ...nodes];
  if (footer.keys.length) result.push({ kind: "metadata", children: footer.keys.map((key): PeekNode => ({ kind: "key", name: key })) });
  return { format: "parquet", access: "metadata", nodes: result, incomplete: !complete };
}
