// Bounds-checked reads shared by the format parsers.

/** What one file offers. Each list holds finished output lines; absent lists mean the view does not apply. */
export type Model = {
  head: string;
  sections: string[];
  segments?: string[];
  symbols?: string[];
  imports?: string[];
  exports?: string[];
  incomplete?: boolean;
};

/** A read past the end of the file. Parsers keep what they read before it and mark the model incomplete. */
export class TruncatedError extends Error {}

export function requireRange(bytes: Buffer, offset: number, size: number, label: string): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || size < 0 || offset + size > bytes.length) throw new TruncatedError(`Truncated ${label}`);
}

export type State = { incomplete: boolean };

/** Runs one table read. A truncated table keeps the lines read so far and marks the state incomplete. */
export function partial(state: State, read: () => void): void {
  try {
    read();
  } catch (error) {
    if (!(error instanceof TruncatedError)) throw error;
    state.incomplete = true;
  }
}

export function u8(bytes: Buffer, offset: number): number {
  requireRange(bytes, offset, 1, "8-bit field");
  return bytes[offset] as number;
}

export function u16(bytes: Buffer, offset: number, little = true): number {
  requireRange(bytes, offset, 2, "16-bit field");
  return little ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset);
}

export function u32(bytes: Buffer, offset: number, little = true): number {
  requireRange(bytes, offset, 4, "32-bit field");
  return little ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
}

export function u64(bytes: Buffer, offset: number, little = true): number {
  requireRange(bytes, offset, 8, "64-bit field");
  const value = little ? bytes.readBigUInt64LE(offset) : bytes.readBigUInt64BE(offset);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}

/** Unsigned LEB128. Values past 2^53 saturate; a run of more than ten bytes is malformed. */
export function uleb(bytes: Buffer, start: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let next = start;
  for (let count = 0; count < 10; count++) {
    const byte = u8(bytes, next++);
    value += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return { value: Math.min(value, Number.MAX_SAFE_INTEGER), next };
    shift += 7;
  }
  throw new TruncatedError("Oversized LEB128 value");
}

/** Signed LEB128, read only to step past it. */
export function sleb(bytes: Buffer, start: number): { next: number } {
  return { next: uleb(bytes, start).next };
}

/** Longest symbol or type name printed, as for ELF and COFF names; longer names end in "…". */
export const NAME_CHARACTERS = 512;

/** Printable text, control characters replaced, at most `maximum` characters. */
export function printable(value: string, maximum = 200): string {
  const text = [...value].map((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? " " : character;
  }).join("").trim();
  return text.length <= maximum ? text : `${text.slice(0, maximum - 1)}…`;
}

/** NUL-terminated string at offset, bounded by `size` and the buffer. */
export function cString(bytes: Buffer, offset: number, size = 512): string {
  if (offset < 0 || offset >= bytes.length) return "";
  const limit = Math.min(bytes.length, offset + size);
  const end = bytes.indexOf(0, offset);
  return printable(bytes.toString("utf8", offset, end < 0 || end > limit ? limit : end), size);
}

/** NUL-terminated string at offset, ending at `end` at the latest, and where the next field starts. */
export function cStringUntil(bytes: Buffer, offset: number, end: number): { value: string; next: number } {
  const limit = Math.min(bytes.length, end);
  requireRange(bytes, offset, 1, "string");
  if (offset >= limit) throw new TruncatedError("Truncated string");
  const stop = bytes.indexOf(0, offset);
  if (stop < 0 || stop >= limit) throw new TruncatedError("Unterminated string");
  return { value: bytes.toString("utf8", offset, stop), next: stop + 1 };
}

export const hex = (value: number): string => `0x${value.toString(16)}`;

export function sectionLine(name: string, offset: number, size: number, extra: string[] = []): string {
  return [name || "-", ...extra, `@${hex(offset)}`, `bytes=${size}`].join(" ");
}
