// Thrift compact-protocol reader: enough to walk a struct field by field and skip what is not needed.
import { MAX_NESTING, nestingError } from "./core.ts";

/** Compact-protocol type codes. 1 and 2 are booleans whose value is the type itself. */
export const STOP = 0;
export const TRUE = 1;
export const FALSE = 2;
export const BYTE = 3;
export const I16 = 4;
export const I32 = 5;
export const I64 = 6;
export const DOUBLE = 7;
export const BINARY = 8;
export const LIST = 9;
export const SET = 10;
export const MAP = 11;
export const STRUCT = 12;

/** A read past the end or an unknown type code; `offset` is where in the buffer it happened. */
export class ThriftError extends Error {
  offset: number;
  constructor(message: string, offset: number) {
    super(message);
    this.offset = offset;
  }
}

export type ThriftReader = {
  offset: () => number;
  /** The next field's id and type, or undefined at the struct's end. `previous` is the id before it. */
  field: (previous: number) => { id: number; type: number } | undefined;
  /** A list or set header: element type and count. */
  list: () => { type: number; size: number };
  i32: () => number;
  /** A BYTE value, which is one raw byte rather than a varint. */
  i8: () => number;
  /** An i64 as a bigint, since row counts and offsets can pass 2^53. */
  i64: () => bigint;
  bool: (type: number) => boolean;
  /** Raw bytes of a binary or string field, as a view into the buffer. */
  binary: () => Uint8Array;
  string: () => string;
  skip: (type: number, depth?: number) => void;
};

export function thriftReader(bytes: Uint8Array): ThriftReader {
  let position = 0;
  const byte = (): number => {
    if (position >= bytes.length) throw new ThriftError("ends in the middle of a value", position);
    return bytes[position++] as number;
  };
  const varint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const next = byte();
      result |= BigInt(next & 0x7f) << shift;
      if ((next & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 63n) throw new ThriftError("has a varint longer than 10 bytes", position);
    }
  };
  const zigzag = (value: bigint): bigint => (value >> 1n) ^ -(value & 1n);
  const smallInt = (): number => {
    const value = zigzag(varint());
    if (value > 2147483647n || value < -2147483648n) throw new ThriftError("has an i32 out of range", position);
    return Number(value);
  };
  const size = (): number => {
    const value = varint();
    if (value > BigInt(bytes.length - position)) throw new ThriftError("declares a length past its end", position);
    return Number(value);
  };
  const binary = (): Uint8Array => {
    const length = size();
    const start = position;
    position += length;
    return bytes.subarray(start, position);
  };
  const list = (): { type: number; size: number } => {
    const header = byte();
    const count = header >> 4 === 15 ? size() : header >> 4;
    return { type: header & 0x0f, size: count };
  };
  const skip = (type: number, depth = 0): void => {
    if (depth > MAX_NESTING) throw nestingError();
    if (type === TRUE || type === FALSE) return;
    if (type === BYTE) {
      byte();
      return;
    }
    if (type === I16 || type === I32 || type === I64) {
      varint();
      return;
    }
    if (type === DOUBLE) {
      if (position + 8 > bytes.length) throw new ThriftError("ends in the middle of a value", position);
      position += 8;
      return;
    }
    if (type === BINARY) {
      binary();
      return;
    }
    if (type === LIST || type === SET) {
      const header = list();
      // A boolean list element takes one byte, not zero as a boolean field does.
      for (let index = 0; index < header.size; index++) {
        if (header.type === TRUE || header.type === FALSE) byte();
        else skip(header.type, depth + 1);
      }
      return;
    }
    if (type === MAP) {
      const count = size();
      if (count === 0) return;
      const types = byte();
      for (let index = 0; index < count; index++) {
        skip(types >> 4, depth + 1);
        skip(types & 0x0f, depth + 1);
      }
      return;
    }
    if (type === STRUCT) {
      let id = 0;
      for (;;) {
        const next = field(id);
        if (!next) return;
        skip(next.type, depth + 1);
        id = next.id;
      }
    }
    throw new ThriftError(`has unknown type code ${type}`, position);
  };
  const field = (previous: number): { id: number; type: number } | undefined => {
    const header = byte();
    const type = header & 0x0f;
    if (type === STOP) return undefined;
    const delta = header >> 4;
    const id = delta === 0 ? smallInt() : previous + delta;
    return { id, type };
  };
  return {
    offset: () => position,
    field,
    list,
    i32: smallInt,
    i8: () => (byte() << 24) >> 24,
    i64: () => zigzag(varint()),
    bool: (type) => {
      if (type === TRUE) return true;
      if (type === FALSE) return false;
      return byte() === 1;
    },
    binary,
    string: () => new TextDecoder().decode(binary()),
    skip,
  };
}
