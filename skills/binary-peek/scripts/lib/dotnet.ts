// .NET metadata (ECMA-335 partition II): the metadata root, its streams and tables, and the types, members and references they hold.
import { hex, NAME_CHARACTERS, printable, requireRange, type State, TruncatedError, u8, u16, u32 } from "./read.ts";

export type DotnetLines = { head: string[]; symbols: string[]; imports: string[]; exports: string[] };

// Table numbers used by name below.
const MODULE = 0x00;
const TYPE_REF = 0x01;
const TYPE_DEF = 0x02;
const FIELD_PTR = 0x03;
const FIELD = 0x04;
const METHOD_PTR = 0x05;
const METHOD = 0x06;
const PARAM_PTR = 0x07;
const PARAM = 0x08;
const MEMBER_REF = 0x0a;
const CUSTOM_ATTRIBUTE = 0x0c;
const EVENT_MAP = 0x12;
const EVENT_PTR = 0x13;
const EVENT = 0x14;
const PROPERTY_MAP = 0x15;
const PROPERTY_PTR = 0x16;
const PROPERTY = 0x17;
const METHOD_SEMANTICS = 0x18;
const MODULE_REF = 0x1a;
const TYPE_SPEC = 0x1b;
const IMPL_MAP = 0x1c;
const ASSEMBLY = 0x20;
const ASSEMBLY_REF = 0x23;
const FILE = 0x26;
const EXPORTED_TYPE = 0x27;
const NESTED_CLASS = 0x29;
const GENERIC_PARAM = 0x2a;

/** Coded indexes: tag bits, then the table each tag selects (-1 for unused tags). */
const CODED = {
  typeDefOrRef: [2, TYPE_DEF, TYPE_REF, TYPE_SPEC],
  hasConstant: [2, FIELD, PARAM, PROPERTY],
  hasCustomAttribute: [5, METHOD, FIELD, TYPE_REF, TYPE_DEF, PARAM, 0x09, MEMBER_REF, MODULE, 0x0e, PROPERTY, EVENT, 0x11, MODULE_REF, TYPE_SPEC, ASSEMBLY, ASSEMBLY_REF, FILE, EXPORTED_TYPE, 0x28, GENERIC_PARAM, 0x2c, 0x2b],
  hasFieldMarshal: [1, FIELD, PARAM],
  hasDeclSecurity: [2, TYPE_DEF, METHOD, ASSEMBLY],
  memberRefParent: [3, TYPE_DEF, TYPE_REF, MODULE_REF, METHOD, TYPE_SPEC],
  hasSemantics: [1, EVENT, PROPERTY],
  methodDefOrRef: [1, METHOD, MEMBER_REF],
  memberForwarded: [1, FIELD, METHOD],
  implementation: [2, FILE, ASSEMBLY_REF, EXPORTED_TYPE],
  customAttributeType: [3, -1, -1, METHOD, MEMBER_REF, -1],
  resolutionScope: [2, MODULE, MODULE_REF, ASSEMBLY_REF, TYPE_REF],
  typeOrMethodDef: [1, TYPE_DEF, METHOD],
} as const;
type Coded = keyof typeof CODED;

/**
 * Column kinds per table: a byte count, a heap, a table index (`t` plus the table number) or a coded index.
 * Every table up to GenericParamConstraint is listed, because a table's offset depends on the sizes of all tables before it.
 */
type Column = 1 | 2 | 4 | "string" | "guid" | "blob" | { table: number } | { coded: Coded };
const t = (table: number): Column => ({ table });
const c = (coded: Coded): Column => ({ coded });
const SCHEMA: Array<Column[] | undefined> = [
  [2, "string", "guid", "guid", "guid"],
  [c("resolutionScope"), "string", "string"],
  [4, "string", "string", c("typeDefOrRef"), t(FIELD), t(METHOD)],
  [t(FIELD)],
  [2, "string", "blob"],
  [t(METHOD)],
  [4, 2, 2, "string", "blob", t(PARAM)],
  [t(PARAM)],
  [2, 2, "string"],
  [t(TYPE_DEF), c("typeDefOrRef")],
  [c("memberRefParent"), "string", "blob"],
  [2, c("hasConstant"), "blob"],
  [c("hasCustomAttribute"), c("customAttributeType"), "blob"],
  [c("hasFieldMarshal"), "blob"],
  [2, c("hasDeclSecurity"), "blob"],
  [2, 4, t(TYPE_DEF)],
  [4, t(FIELD)],
  ["blob"],
  [t(TYPE_DEF), t(EVENT)],
  [t(EVENT)],
  [2, "string", c("typeDefOrRef")],
  [t(TYPE_DEF), t(PROPERTY)],
  [t(PROPERTY)],
  [2, "string", "blob"],
  [2, t(METHOD), c("hasSemantics")],
  [t(TYPE_DEF), c("methodDefOrRef"), c("methodDefOrRef")],
  ["string"],
  ["blob"],
  [2, c("memberForwarded"), "string", t(MODULE_REF)],
  [4, t(FIELD)],
  [4, 4],
  [4],
  [4, 2, 2, 2, 2, 4, "blob", "string", "string"],
  [4],
  [4, 4, 4],
  [2, 2, 2, 2, 4, "blob", "string", "string", "blob"],
  [4, t(ASSEMBLY_REF)],
  [4, 4, 4, t(ASSEMBLY_REF)],
  [4, "string", "blob"],
  [4, 4, "string", "string", c("implementation")],
  [4, 4, "string", c("implementation")],
  [t(TYPE_DEF), t(TYPE_DEF)],
  [2, 2, c("typeOrMethodDef"), "string"],
  [c("methodDefOrRef"), "blob"],
  [t(GENERIC_PARAM), c("typeDefOrRef")],
];

const PRIMITIVES = new Map([
  [0x01, "void"], [0x02, "bool"], [0x03, "char"], [0x04, "sbyte"], [0x05, "byte"], [0x06, "short"], [0x07, "ushort"], [0x08, "int"],
  [0x09, "uint"], [0x0a, "long"], [0x0b, "ulong"], [0x0c, "float"], [0x0d, "double"], [0x0e, "string"], [0x16, "TypedReference"],
  [0x18, "nint"], [0x19, "nuint"], [0x1c, "object"],
]);
/** C# keywords for System types named by reference in a signature. */
const KEYWORDS = new Map([
  ["Object", "object"], ["String", "string"], ["Boolean", "bool"], ["Char", "char"], ["SByte", "sbyte"], ["Byte", "byte"], ["Int16", "short"],
  ["UInt16", "ushort"], ["Int32", "int"], ["UInt32", "uint"], ["Int64", "long"], ["UInt64", "ulong"], ["Single", "float"], ["Double", "double"],
  ["Decimal", "decimal"], ["Void", "void"], ["IntPtr", "nint"], ["UIntPtr", "nuint"],
]);
const TYPE_ACCESS = ["internal", "public", "public", "private", "protected", "internal", "private protected", "protected internal"];
const MEMBER_ACCESS = ["compilercontrolled", "private", "private protected", "internal", "protected", "protected internal", "public"];
/** Member access values a caller outside the assembly can reach: protected, protected internal, public. */
const VISIBLE_MEMBER = new Set([4, 5, 6]);

type Heap = { start: number; end: number };
type Ref = { table: number; row: number };
type Context = { typeParams: string[]; methodParams: string[] };
type Parameter = { type: string; byref: boolean; readonly: boolean };
type MethodSignature = { returns: Parameter; parameters: Parameter[]; generic: number; vararg: boolean };

/** A signature blob being read. Reads past its end throw TruncatedError. */
type Cursor = { bytes: Buffer; at: number; end: number };

function next(cursor: Cursor): number {
  if (cursor.at >= cursor.end) throw new TruncatedError("Truncated signature");
  return u8(cursor.bytes, cursor.at++);
}

function peek(cursor: Cursor): number {
  if (cursor.at >= cursor.end) throw new TruncatedError("Truncated signature");
  return u8(cursor.bytes, cursor.at);
}

/** ECMA-335 compressed unsigned integer: one, two or four bytes. */
function compressed(cursor: Cursor): number {
  const first = next(cursor);
  if (!(first & 0x80)) return first;
  if ((first & 0xc0) === 0x80) return ((first & 0x3f) << 8) | next(cursor);
  if ((first & 0xe0) === 0xc0) return ((first & 0x1f) * 0x1000000) + (next(cursor) << 16) + (next(cursor) << 8) + next(cursor);
  throw new TruncatedError("Invalid compressed integer");
}

/** Reads the metadata at file offset `root`. Throws TruncatedError when the root or the tables header is cut. */
function metadataTables(bytes: Buffer, root: number, state: State) {
  requireRange(bytes, root, 16, "metadata root");
  if (u32(bytes, root) !== 0x424a5342) throw new TruncatedError("Bad metadata signature");
  const versionLength = u32(bytes, root + 12);
  let at = root + 16 + versionLength;
  const streamCount = u16(bytes, at + 2);
  at += 4;
  const streams = new Map<string, Heap>();
  for (let index = 0; index < streamCount; index++) {
    const offset = u32(bytes, at);
    const size = u32(bytes, at + 4);
    const nameEnd = bytes.indexOf(0, at + 8);
    if (nameEnd < 0) throw new TruncatedError("Truncated stream name");
    const name = bytes.toString("latin1", at + 8, nameEnd);
    at = at + 8 + Math.ceil((nameEnd - (at + 8) + 1) / 4) * 4;
    const start = root + offset;
    if (start + size > bytes.length) state.incomplete = true;
    streams.set(name, { start, end: Math.min(bytes.length, start + size) });
  }
  return streams;
}

/** The lines .NET metadata adds to a PE file: head facts, and types, members and references for the list views. */
export function dotnetMetadata(bytes: Buffer, clr: number, fileOffset: (rva: number) => number | undefined, state: State): DotnetLines {
  const lines: DotnetLines = { head: [], symbols: [], imports: [], exports: [] };
  const flags = u32(bytes, clr + 16);
  const entryToken = u32(bytes, clr + 20);
  // ReadyToRun images carry precompiled native code; without that header, a clear IL-only flag means C++/CLI mixed code.
  const readyToRun = clr + 72 <= bytes.length && u32(bytes, clr + 64) !== 0;
  if (readyToRun) lines.head.push("r2r");
  else if (!(flags & 1)) lines.head.push("mixed");
  const root = fileOffset(u32(bytes, clr + 8));
  if (root === undefined) {
    state.incomplete = true;
    return lines;
  }
  const streams = metadataTables(bytes, root, state);
  const tablesStream = streams.get("#~") ?? streams.get("#-");
  if (!tablesStream) return lines;
  const stringsHeap = streams.get("#Strings") ?? { start: 0, end: 0 };
  const blobHeap = streams.get("#Blob") ?? { start: 0, end: 0 };

  // Tables header: heap index sizes, then a row count for each table present.
  const header = tablesStream.start;
  const heapSizes = u8(bytes, header + 6);
  const validLow = u32(bytes, header + 8);
  const validHigh = u32(bytes, header + 12);
  const rows: number[] = new Array(64).fill(0);
  let at = header + 24;
  for (let table = 0; table < 64; table++) {
    const present = table < 32 ? (validLow >>> table) & 1 : (validHigh >>> (table - 32)) & 1;
    if (!present) continue;
    rows[table] = u32(bytes, at);
    at += 4;
  }
  if (heapSizes & 0x40) at += 4;
  const large = streams.has("#JTD");
  const stringWidth = large || heapSizes & 1 ? 4 : 2;
  const guidWidth = large || heapSizes & 2 ? 4 : 2;
  const blobWidth = large || heapSizes & 4 ? 4 : 2;
  const rowCount = (table: number) => rows[table] ?? 0;
  const indexWidth = (table: number) => (large || rowCount(table) >= 0x10000 ? 4 : 2);
  const codedWidth = (coded: Coded) => {
    const [bits, ...tables] = CODED[coded];
    const most = Math.max(...tables.map((table) => (table < 0 ? 0 : rowCount(table))));
    return large || most >= 2 ** (16 - bits) ? 4 : 2;
  };
  const width = (column: Column): number =>
    typeof column === "number" ? column
    : column === "string" ? stringWidth
    : column === "guid" ? guidWidth
    : column === "blob" ? blobWidth
    : "table" in column ? indexWidth(column.table)
    : codedWidth(column.coded);

  // Table layout. Rows the stream cannot hold are left out, and so is every table after one whose schema is unknown.
  type Layout = { start: number; rowSize: number; offsets: number[]; widths: number[]; readable: number };
  const layouts: Array<Layout | undefined> = [];
  const streamEnd = tablesStream.end;
  let cursor = at;
  for (let table = 0; table < 64; table++) {
    if (!rowCount(table)) continue;
    const schema = SCHEMA[table];
    if (!schema) {
      state.incomplete = true;
      break;
    }
    const widths = schema.map(width);
    const offsets: number[] = [];
    let rowSize = 0;
    for (const size of widths) {
      offsets.push(rowSize);
      rowSize += size;
    }
    const fits = Math.max(0, Math.floor((streamEnd - cursor) / rowSize));
    const readable = Math.min(rowCount(table), fits);
    if (readable < rowCount(table)) state.incomplete = true;
    layouts[table] = { start: cursor, rowSize, offsets, widths, readable };
    cursor += rowCount(table) * rowSize;
  }
  const count = (table: number) => layouts[table]?.readable ?? 0;
  /** One cell, by 1-based row. Rows outside the readable range read as 0. */
  const cell = (table: number, row: number, column: number): number => {
    const layout = layouts[table];
    if (!layout || row < 1 || row > layout.readable) return 0;
    const offset = layout.start + (row - 1) * layout.rowSize + (layout.offsets[column] ?? 0);
    const size = layout.widths[column] ?? 0;
    return size === 1 ? u8(bytes, offset) : size === 2 ? u16(bytes, offset) : u32(bytes, offset);
  };
  const decode = (coded: Coded, value: number): Ref => {
    const [bits, ...tables] = CODED[coded];
    return { table: tables[value & ((1 << bits) - 1)] ?? -1, row: value >>> bits };
  };

  const stringCache = new Map<number, string>();
  const text = (index: number): string => {
    const cached = stringCache.get(index);
    if (cached !== undefined) return cached;
    const start = stringsHeap.start + index;
    let value = "";
    if (index && start < stringsHeap.end) {
      const stop = bytes.indexOf(0, start);
      value = printable(bytes.toString("utf8", start, stop < 0 || stop > stringsHeap.end ? stringsHeap.end : stop), NAME_CHARACTERS);
    } else if (index) state.incomplete = true;
    stringCache.set(index, value);
    return value;
  };
  /** A blob's bytes as a cursor, or undefined when the index is 0 or outside the heap. */
  const blob = (index: number): Cursor | undefined => {
    if (!index) return undefined;
    const start = blobHeap.start + index;
    if (start >= blobHeap.end) {
      state.incomplete = true;
      return undefined;
    }
    try {
      const length = { bytes, at: start, end: blobHeap.end };
      const size = compressed(length);
      if (length.at + size > blobHeap.end) throw new TruncatedError("Truncated blob");
      return { bytes, at: length.at, end: length.at + size };
    } catch (error) {
      if (!(error instanceof TruncatedError)) throw error;
      state.incomplete = true;
      return undefined;
    }
  };

  // Lists that a parent row owns: rows from its own start to the next parent's start, through a Ptr table when one is present.
  const list = (parent: number, column: number, target: number, pointer: number, row: number): number[] => {
    const limit = count(target) + 1;
    const start = cell(parent, row, column);
    const end = row < count(parent) ? cell(parent, row + 1, column) : rowCount(parent) === count(parent) ? limit : start;
    const result: number[] = [];
    for (let index = Math.max(1, start); index < Math.min(end, limit); index++) result.push(count(pointer) ? cell(pointer, index, 0) : index);
    return result;
  };

  // Ownership maps built once.
  const enclosing = new Map<number, number>();
  for (let row = 1; row <= count(NESTED_CLASS); row++) enclosing.set(cell(NESTED_CLASS, row, 0), cell(NESTED_CLASS, row, 1));
  // Generic parameter names per owner, in parameter-number order.
  const genericParams = new Map<string, Array<{ number: number; name: string }>>();
  for (let row = 1; row <= count(GENERIC_PARAM); row++) {
    const owner = decode("typeOrMethodDef", cell(GENERIC_PARAM, row, 2));
    const key = `${owner.table}:${owner.row}`;
    const names = genericParams.get(key) ?? [];
    names.push({ number: cell(GENERIC_PARAM, row, 0), name: text(cell(GENERIC_PARAM, row, 3)) });
    genericParams.set(key, names);
  }
  for (const names of genericParams.values()) names.sort((left, right) => left.number - right.number);
  const paramsOf = (table: number, row: number) => (genericParams.get(`${table}:${row}`) ?? []).map((item) => item.name);
  const accessors = new Map<string, Array<{ semantics: number; method: number }>>();
  const accessorMethods = new Set<number>();
  for (let row = 1; row <= count(METHOD_SEMANTICS); row++) {
    const association = decode("hasSemantics", cell(METHOD_SEMANTICS, row, 2));
    const key = `${association.table}:${association.row}`;
    const method = cell(METHOD_SEMANTICS, row, 1);
    const methods = accessors.get(key) ?? [];
    methods.push({ semantics: cell(METHOD_SEMANTICS, row, 0), method });
    accessors.set(key, methods);
    accessorMethods.add(method);
  }
  const owners = (mapTable: number, column: number, target: number, pointer: number) => {
    const result = new Map<number, number[]>();
    for (let row = 1; row <= count(mapTable); row++) result.set(cell(mapTable, row, 0), list(mapTable, column, target, pointer, row));
    return result;
  };
  const propertiesOf = owners(PROPERTY_MAP, 1, PROPERTY, PROPERTY_PTR);
  const eventsOf = owners(EVENT_MAP, 1, EVENT, EVENT_PTR);

  // Names. A generic name such as Dictionary`2 takes its arguments from the parameter list, which nested types share with their outer types.
  const assemblyRefName = (row: number) => text(cell(ASSEMBLY_REF, row, 6)) || `<assembly ${row}>`;
  const moduleRefName = (row: number) => text(cell(MODULE_REF, row, 0)) || `<module ${row}>`;
  const generic = (segments: string[], namespace: string, args: string[] | undefined, full: boolean): string => {
    let used = 0;
    const parts = segments.map((segment) => {
      const match = /^(.*)`(\d+)$/s.exec(segment);
      if (!match) return segment;
      const arity = Number(match[2]);
      const names = (args ?? []).slice(used, used + arity);
      used += arity;
      // Without argument names an open generic keeps its metadata form, such as Dictionary`2.
      return names.length === arity && names.every(Boolean) ? `${match[1]}<${names.join(", ")}>` : segment;
    });
    if (!full && !args?.length && segments.length === 1 && namespace === "System") {
      const keyword = KEYWORDS.get(parts[0] ?? "");
      if (keyword) return keyword;
    }
    const name = parts.join("+");
    return full && namespace ? `${namespace}.${name}` : name;
  };
  const typeDefNames = new Map<string, string>();
  const typeDefName = (row: number, full: boolean, args?: string[]): string => {
    const key = `${row}:${full}`;
    const known = args ? undefined : typeDefNames.get(key);
    if (known !== undefined) return known;
    const name = typeDefNameOf(row, full, args);
    if (!args) typeDefNames.set(key, name);
    return name;
  };
  function typeDefNameOf(row: number, full: boolean, args?: string[]): string {
    const segments: string[] = [];
    const seen = new Set<number>();
    let current = row;
    let namespace = "";
    while (current && !seen.has(current)) {
      seen.add(current);
      segments.unshift(text(cell(TYPE_DEF, current, 1)) || `<type ${current}>`);
      namespace = text(cell(TYPE_DEF, current, 2));
      current = enclosing.get(current) ?? 0;
    }
    if (current) state.incomplete = true;
    return generic(segments, namespace, args ?? paramsOf(TYPE_DEF, row), full);
  }
  /** A TypeRef's name and the assembly, module or other scope it resolves to. */
  const typeRef = (row: number, full: boolean, args?: string[]): { name: string; scope: string } => {
    const segments: string[] = [];
    const seen = new Set<number>();
    let current = row;
    let namespace = "";
    let scope = "<exported>";
    while (current && !seen.has(current)) {
      seen.add(current);
      segments.unshift(text(cell(TYPE_REF, current, 1)) || `<type ref ${current}>`);
      namespace = text(cell(TYPE_REF, current, 2));
      const parent = decode("resolutionScope", cell(TYPE_REF, current, 0));
      current = 0;
      if (parent.table === TYPE_REF) current = parent.row;
      else if (parent.table === ASSEMBLY_REF && parent.row) scope = assemblyRefName(parent.row);
      else if (parent.table === MODULE_REF && parent.row) scope = moduleRefName(parent.row);
      else if (parent.table === MODULE && parent.row) scope = "<self>";
    }
    if (current) state.incomplete = true;
    return { name: generic(segments, namespace, args, full), scope };
  };

  // Signatures.
  const activeSpecs = new Set<number>();
  const typeSpec = (row: number, context: Context, full: boolean): string => {
    const cursor = blob(cell(TYPE_SPEC, row, 0));
    if (!cursor || activeSpecs.has(row)) {
      state.incomplete = true;
      return "?";
    }
    activeSpecs.add(row);
    try {
      return type(cursor, context, full);
    } finally {
      activeSpecs.delete(row);
    }
  };
  const encodedType = (value: number, context: Context, full: boolean, args?: string[]): string => {
    const ref = decode("typeDefOrRef", value);
    if (ref.table === TYPE_DEF) return typeDefName(ref.row, full, args ?? []);
    if (ref.table === TYPE_REF) return typeRef(ref.row, full, args).name;
    return typeSpec(ref.row, context, full);
  };
  /** The scope of the type a TypeDefOrRef value names: an assembly for references, "<self>" for definitions. */
  const scopeOf = (ref: Ref, seen = new Set<number>()): string => {
    if (ref.table === TYPE_REF) return typeRef(ref.row, false).scope;
    if (ref.table !== TYPE_SPEC || seen.has(ref.row)) return "<self>";
    seen.add(ref.row);
    const cursor = blob(cell(TYPE_SPEC, ref.row, 0));
    if (!cursor) return "<self>";
    try {
      if (next(cursor) !== 0x15) return "<self>";
      next(cursor);
      return scopeOf(decode("typeDefOrRef", compressed(cursor)), seen);
    } catch (error) {
      if (!(error instanceof TruncatedError)) throw error;
      return "<self>";
    }
  };
  /** modreq(InAttribute) before a byref marks `in` parameters and `ref readonly` returns. */
  const isInAttribute = (value: number) => {
    const ref = decode("typeDefOrRef", value);
    if (ref.table !== TYPE_REF && ref.table !== TYPE_DEF) return false;
    return text(cell(ref.table, ref.row, 1)) === "InAttribute" && text(cell(ref.table, ref.row, 2)) === "System.Runtime.InteropServices";
  };
  function type(cursor: Cursor, context: Context, full = false): string {
    const element = next(cursor);
    const primitive = PRIMITIVES.get(element);
    if (primitive) return primitive;
    switch (element) {
      case 0x0f:
        return `${type(cursor, context)}*`;
      case 0x10:
        return `ref ${type(cursor, context)}`;
      case 0x11:
      case 0x12:
        return encodedType(compressed(cursor), context, full);
      case 0x13: {
        const index = compressed(cursor);
        return context.typeParams[index] || `!${index}`;
      }
      case 0x1e: {
        const index = compressed(cursor);
        return context.methodParams[index] || `!!${index}`;
      }
      case 0x14: {
        const element = type(cursor, context);
        const rank = compressed(cursor);
        const sizes = compressed(cursor);
        for (let index = 0; index < sizes; index++) compressed(cursor);
        const bounds = compressed(cursor);
        for (let index = 0; index < bounds; index++) compressed(cursor);
        // The runtime allows at most 32 dimensions; a larger rank prints as a number.
        return rank <= 32 ? `${element}[${",".repeat(Math.max(0, rank - 1))}]` : `${element}[rank=${rank}]`;
      }
      case 0x15: {
        next(cursor);
        const definition = compressed(cursor);
        const argumentCount = compressed(cursor);
        const args: string[] = [];
        for (let index = 0; index < argumentCount; index++) args.push(type(cursor, context));
        const ref = decode("typeDefOrRef", definition);
        if (ref.table === TYPE_REF && args.length === 1 && text(cell(TYPE_REF, ref.row, 1)) === "Nullable`1" && text(cell(TYPE_REF, ref.row, 2)) === "System") return `${args[0]}?`;
        return encodedType(definition, context, full, args);
      }
      case 0x1b: {
        const signature = methodSignature(cursor, context);
        return `delegate*<${[...signature.parameters.map(parameterType), returnType(signature.returns)].join(", ")}>`;
      }
      case 0x1d:
        return `${type(cursor, context)}[]`;
      case 0x1f:
      case 0x20:
        compressed(cursor);
        return type(cursor, context, full);
      case 0x41:
        return "...";
      case 0x45:
        return type(cursor, context, full);
      default:
        throw new TruncatedError(`Unknown element type ${hex(element)}`);
    }
  }
  const parameter = (cursor: Cursor, context: Context): Parameter => {
    let readonly = false;
    while (peek(cursor) === 0x1f || peek(cursor) === 0x20) {
      next(cursor);
      readonly ||= isInAttribute(compressed(cursor));
    }
    const byref = peek(cursor) === 0x10;
    if (byref) next(cursor);
    return { type: type(cursor, context), byref, readonly };
  };
  const parameterType = (item: Parameter) => (item.byref ? `${item.readonly ? "in" : "ref"} ${item.type}` : item.type);
  const returnType = (item: Parameter) => (item.byref ? `${item.readonly ? "ref readonly" : "ref"} ${item.type}` : item.type);
  function methodSignature(cursor: Cursor, context: Context): MethodSignature {
    const convention = next(cursor);
    const genericCount = convention & 0x10 ? compressed(cursor) : 0;
    const total = compressed(cursor);
    const returns = parameter(cursor, context);
    const parameters: Parameter[] = [];
    let vararg = false;
    for (let index = 0; index < total; index++) {
      if (peek(cursor) === 0x41) {
        next(cursor);
        vararg = true;
      }
      parameters.push(parameter(cursor, context));
    }
    return { returns, parameters, generic: genericCount, vararg };
  }
  /** Runs a signature decode; a malformed or cyclic signature prints "?" and marks the model incomplete. */
  const safely = <T>(read: () => T, fallback: T): T => {
    try {
      return read();
    } catch (error) {
      // RangeError is a call stack exhausted by a crafted, deeply nested signature.
      if (!(error instanceof TruncatedError) && !(error instanceof RangeError)) throw error;
      state.incomplete = true;
      return fallback;
    }
  };

  // Definitions.
  const typeFlags = (row: number) => cell(TYPE_DEF, row, 0);
  const visibleType = new Map<number, boolean>();
  const isVisible = (row: number): boolean => {
    const known = visibleType.get(row);
    if (known !== undefined) return known;
    visibleType.set(row, false);
    const access = typeFlags(row) & 7;
    const parent = enclosing.get(row);
    const result = access === 1 || ((access === 2 || access === 4 || access === 7) && parent !== undefined && isVisible(parent));
    visibleType.set(row, result);
    return result;
  };
  const baseName = (row: number) => {
    const ref = decode("typeDefOrRef", cell(TYPE_DEF, row, 3));
    if (ref.table === TYPE_REF) return `${text(cell(TYPE_REF, ref.row, 2))}.${text(cell(TYPE_REF, ref.row, 1))}`;
    if (ref.table === TYPE_DEF && ref.row) return `${text(cell(TYPE_DEF, ref.row, 2))}.${text(cell(TYPE_DEF, ref.row, 1))}`;
    return "";
  };
  const typeLine = (row: number, full: string) => {
    const flags = typeFlags(row);
    const base = baseName(row);
    const own = `${text(cell(TYPE_DEF, row, 2))}.${text(cell(TYPE_DEF, row, 1))}`;
    const kind = flags & 0x20 ? "interface"
      : base === "System.Enum" ? "enum"
      : base === "System.ValueType" && own !== "System.Enum" ? "struct"
      : base === "System.MulticastDelegate" ? "delegate"
      : "class";
    const modifiers = kind !== "class" ? "" : (flags & 0x180) === 0x180 ? "static " : flags & 0x80 ? "abstract " : flags & 0x100 ? "sealed " : "";
    return `${TYPE_ACCESS[flags & 7]} ${modifiers}${kind} ${full}`;
  };
  const methodModifiers = (flags: number) => {
    const words: string[] = [];
    if (flags & 0x10) words.push("static");
    if (flags & 0x400) words.push("abstract");
    else if (flags & 0x40 && !(flags & 0x100)) words.push(flags & 0x20 ? "sealed override" : "override");
    else if (flags & 0x40 && !(flags & 0x20)) words.push("virtual");
    if (flags & 0x2000) words.push("extern");
    return words.map((word) => `${word} `).join("");
  };
  const methodLine = (method: number, owner: string, context: Context) => {
    const flags = cell(METHOD, method, 2);
    const name = text(cell(METHOD, method, 3));
    const typeParams = paramsOf(METHOD, method);
    const scope: Context = { typeParams: context.typeParams, methodParams: typeParams };
    const names = new Map<number, { name: string; flags: number }>();
    for (const param of list(METHOD, 5, PARAM, PARAM_PTR, method)) names.set(cell(PARAM, param, 1), { name: text(cell(PARAM, param, 2)), flags: cell(PARAM, param, 0) });
    const signature = safely(() => {
      const cursor = blob(cell(METHOD, method, 4));
      return cursor ? methodSignature(cursor, scope) : undefined;
    }, undefined);
    const isConstructor = name === ".ctor" || name === ".cctor";
    const generics = typeParams.length ? `<${typeParams.join(", ")}>` : "";
    const parameters = signature
      ? signature.parameters.map((item, index) => {
          const param = names.get(index + 1);
          const prefix = item.byref ? (item.readonly ? "in " : param && param.flags & 2 && !(param.flags & 1) ? "out " : "ref ") : "";
          return `${prefix}${item.type}${param?.name ? ` ${param.name}` : ""}`;
        }).concat(signature.vararg ? ["..."] : []).join(", ")
      : "?";
    const returns = isConstructor ? "" : `${signature ? returnType(signature.returns) : "?"} `;
    return `${MEMBER_ACCESS[flags & 7]} ${methodModifiers(flags)}${returns}${owner}::${name}${generics}(${parameters})`;
  };
  const fieldLine = (field: number, owner: string, context: Context) => {
    const flags = cell(FIELD, field, 0);
    const fieldType = safely(() => {
      const cursor = blob(cell(FIELD, field, 2));
      if (!cursor) return "?";
      next(cursor);
      return parameterType(parameter(cursor, context));
    }, "?");
    const modifiers = flags & 0x40 ? "const " : `${flags & 0x10 ? "static " : ""}${flags & 0x20 ? "readonly " : ""}`;
    return `${MEMBER_ACCESS[flags & 7]} ${modifiers}${fieldType} ${owner}::${text(cell(FIELD, field, 1))}`;
  };
  /** The most visible accessor's access sets the property's or event's access; others that differ are named per accessor. */
  const accessorAccess = (key: string) => {
    const methods = accessors.get(key) ?? [];
    const rank = (access: number) => [0, 1, 2, 3, 4, 5, 6].indexOf(access);
    const best = methods.reduce((most, item) => Math.max(most, rank(cell(METHOD, item.method, 2) & 7)), 0);
    const anyStatic = methods.some((item) => cell(METHOD, item.method, 2) & 0x10);
    return { methods, best, anyStatic };
  };
  const propertyLine = (property: number, owner: string, context: Context, visibleOnly: boolean) => {
    const { methods, best, anyStatic } = accessorAccess(`${PROPERTY}:${property}`);
    if (visibleOnly && !VISIBLE_MEMBER.has(best)) return undefined;
    const signature = safely(() => {
      const cursor = blob(cell(PROPERTY, property, 2));
      if (!cursor) return undefined;
      next(cursor);
      const total = compressed(cursor);
      const result = parameter(cursor, context);
      const indexes: string[] = [];
      for (let index = 0; index < total; index++) indexes.push(parameterType(parameter(cursor, context)));
      return { type: returnType(result), indexes };
    }, undefined);
    const parts = methods
      .filter((item) => item.semantics === 1 || item.semantics === 2)
      .sort((left, right) => right.semantics - left.semantics)
      .map((item) => {
        const access = cell(METHOD, item.method, 2) & 7;
        return `${access === best ? "" : `${MEMBER_ACCESS[access]} `}${item.semantics === 2 ? "get" : "set"};`;
      });
    const indexer = signature?.indexes.length ? `[${signature.indexes.join(", ")}]` : "";
    return `${MEMBER_ACCESS[best]} ${anyStatic ? "static " : ""}${signature?.type ?? "?"} ${owner}::${text(cell(PROPERTY, property, 1))}${indexer} { ${parts.join(" ")} }`.replace("{  }", "{ }");
  };
  const eventLine = (event: number, owner: string, context: Context, visibleOnly: boolean) => {
    const { best, anyStatic } = accessorAccess(`${EVENT}:${event}`);
    if (visibleOnly && !VISIBLE_MEMBER.has(best)) return undefined;
    const handler = safely(() => encodedType(cell(EVENT, event, 2), context, false), "?");
    return `${MEMBER_ACCESS[best]} ${anyStatic ? "static " : ""}event ${handler} ${owner}::${text(cell(EVENT, event, 1))}`;
  };

  for (let row = 1; row <= count(TYPE_DEF); row++) {
    const full = typeDefName(row, true);
    const context: Context = { typeParams: paramsOf(TYPE_DEF, row), methodParams: [] };
    const fields = list(TYPE_DEF, 4, FIELD, FIELD_PTR, row);
    const methods = list(TYPE_DEF, 5, METHOD, METHOD_PTR, row).filter((method) => !accessorMethods.has(method));
    const properties = propertiesOf.get(row) ?? [];
    const events = eventsOf.get(row) ?? [];
    // <Module> holds global members; list it only when it has some.
    if (row === 1 && !fields.length && !methods.length) continue;
    const visible = isVisible(row);
    const line = typeLine(row, full);
    lines.symbols.push(line);
    if (visible) lines.exports.push(line);
    for (const field of fields) {
      const member = fieldLine(field, full, context);
      lines.symbols.push(member);
      if (visible && VISIBLE_MEMBER.has(cell(FIELD, field, 0) & 7)) lines.exports.push(member);
    }
    for (const method of methods) {
      const member = methodLine(method, full, context);
      lines.symbols.push(member);
      if (visible && VISIBLE_MEMBER.has(cell(METHOD, method, 2) & 7)) lines.exports.push(member);
    }
    for (const property of properties) {
      lines.symbols.push(propertyLine(property, full, context, false) as string);
      const exported = visible ? propertyLine(property, full, context, true) : undefined;
      if (exported) lines.exports.push(exported);
    }
    for (const event of events) {
      lines.symbols.push(eventLine(event, full, context, false) as string);
      const exported = visible ? eventLine(event, full, context, true) : undefined;
      if (exported) lines.exports.push(exported);
    }
  }

  // Exported types: forwarders to another assembly, and types in another file of this assembly.
  const exportedName = (row: number): { name: string; target: string } => {
    const segments: string[] = [];
    const seen = new Set<number>();
    let current = row;
    let namespace = "";
    let target = "";
    while (current && !seen.has(current)) {
      seen.add(current);
      segments.unshift(text(cell(EXPORTED_TYPE, current, 2)));
      namespace = text(cell(EXPORTED_TYPE, current, 3));
      const implementation = decode("implementation", cell(EXPORTED_TYPE, current, 4));
      current = 0;
      if (implementation.table === EXPORTED_TYPE) current = implementation.row;
      else if (implementation.table === ASSEMBLY_REF) target = `forwarded to ${assemblyRefName(implementation.row)}`;
      else if (implementation.table === FILE) target = `in ${text(cell(FILE, implementation.row, 1))}`;
    }
    return { name: generic(segments, namespace, undefined, true), target };
  };
  for (let row = 1; row <= count(EXPORTED_TYPE); row++) {
    const { name, target } = exportedName(row);
    lines.exports.push(`exported ${name}${target ? ` ${target}` : ""}`);
  }

  // References: assemblies, P/Invoke targets, types, then members.
  for (let row = 1; row <= count(ASSEMBLY_REF); row++) {
    const version = [0, 1, 2, 3].map((column) => cell(ASSEMBLY_REF, row, column)).join(".");
    lines.imports.push(`needs ${assemblyRefName(row)} ${version}`);
  }
  for (let row = 1; row <= count(IMPL_MAP); row++) {
    const member = decode("memberForwarded", cell(IMPL_MAP, row, 1));
    const fallback = member.table === METHOD ? text(cell(METHOD, member.row, 3)) : text(cell(FIELD, member.row, 1));
    lines.imports.push(`${moduleRefName(cell(IMPL_MAP, row, 3))}!${text(cell(IMPL_MAP, row, 2)) || fallback}`);
  }
  for (let row = 1; row <= count(TYPE_REF); row++) {
    const { name, scope } = typeRef(row, true);
    lines.imports.push(`${scope}!${name}`);
  }
  for (let row = 1; row <= count(MEMBER_REF); row++) {
    const parent = decode("memberRefParent", cell(MEMBER_REF, row, 0));
    const name = text(cell(MEMBER_REF, row, 1));
    const context: Context = { typeParams: [], methodParams: [] };
    let scope = "<self>";
    let owner = "";
    if (parent.table === TYPE_REF || parent.table === TYPE_SPEC) {
      scope = scopeOf(parent);
      owner = parent.table === TYPE_REF ? typeRef(parent.row, true).name : safely(() => typeSpec(parent.row, context, true), "?");
    } else if (parent.table === TYPE_DEF) owner = typeDefName(parent.row, true);
    else if (parent.table === MODULE_REF) scope = moduleRefName(parent.row);
    else if (parent.table === METHOD) owner = text(cell(METHOD, parent.row, 3));
    const member = owner ? `${owner}::${name}` : name;
    const line = safely(() => {
      const cursor = blob(cell(MEMBER_REF, row, 2));
      if (!cursor) return `${member} : ?`;
      if (peek(cursor) === 0x06) {
        next(cursor);
        return `${member} : ${parameterType(parameter(cursor, context))}`;
      }
      const signature = methodSignature(cursor, context);
      // A reference carries only the generic arity, written as in documentation IDs: Method``1.
      const generics = signature.generic ? `\`\`${signature.generic}` : "";
      const parameters = signature.parameters.map(parameterType).concat(signature.vararg ? ["..."] : []).join(", ");
      const returns = name === ".ctor" || name === ".cctor" ? "" : ` : ${returnType(signature.returns)}`;
      return `${member}${generics}(${parameters})${returns}`;
    }, `${member} : ?`);
    lines.imports.push(`${scope}!${line}`);
  }

  // Head facts: assembly name and version, target framework, reference count, managed entry point.
  if (count(ASSEMBLY)) {
    const version = [1, 2, 3, 4].map((column) => cell(ASSEMBLY, 1, column)).join(".");
    lines.head.push(`assembly=${printable(text(cell(ASSEMBLY, 1, 7)), 80)}`, `version=${version}`);
  } else if (count(MODULE)) lines.head.push(`module=${printable(text(cell(MODULE, 1, 1)), 80)}`);
  for (let row = 1; row <= count(CUSTOM_ATTRIBUTE); row++) {
    const parent = decode("hasCustomAttribute", cell(CUSTOM_ATTRIBUTE, row, 0));
    if (parent.table !== ASSEMBLY) continue;
    const attributeType = decode("customAttributeType", cell(CUSTOM_ATTRIBUTE, row, 1));
    if (attributeType.table !== MEMBER_REF) continue;
    const owner = decode("memberRefParent", cell(MEMBER_REF, attributeType.row, 0));
    if (owner.table !== TYPE_REF || text(cell(TYPE_REF, owner.row, 1)) !== "TargetFrameworkAttribute") continue;
    const framework = safely(() => {
      const cursor = blob(cell(CUSTOM_ATTRIBUTE, row, 2));
      if (!cursor || next(cursor) !== 1 || next(cursor) !== 0 || peek(cursor) === 0xff) return "";
      const length = compressed(cursor);
      if (cursor.at + length > cursor.end) throw new TruncatedError("Truncated attribute string");
      return printable(bytes.toString("utf8", cursor.at, cursor.at + length), 80);
    }, "");
    if (framework) lines.head.push(`tfm=${framework.replace(/\s+/g, "")}`);
  }
  if (count(ASSEMBLY_REF)) lines.head.push(`refs=${count(ASSEMBLY_REF)}`);
  if (!(flags & 0x10) && entryToken >>> 24 === METHOD) {
    const method = entryToken & 0xffffff;
    const owner = findOwner(method);
    lines.head.push(`main=${owner ? `${typeDefName(owner, true)}::` : ""}${text(cell(METHOD, method, 3))}`);
  }
  function findOwner(method: number): number | undefined {
    for (let row = 1; row <= count(TYPE_DEF); row++) if (list(TYPE_DEF, 5, METHOD, METHOD_PTR, row).includes(method)) return row;
    return undefined;
  }
  return lines;
}
