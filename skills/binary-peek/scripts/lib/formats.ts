// Parsers for PE, COFF, ELF, Unix/Windows archives, and WebAssembly. Every read is bounds-checked.

export const FORMATS = ["pe", "coff", "elf", "archive", "wasm"] as const;
export type Format = (typeof FORMATS)[number];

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

const MAX_TABLE = 100_000;
/** PE imports read at most this many thunks in all, so a crafted table cannot run for minutes. */
const MAX_IMPORTS = 100_000;

/** A read past the end of the file. Parsers keep what they read before it and mark the model incomplete. */
class TruncatedError extends Error {}

function requireRange(bytes: Buffer, offset: number, size: number, label: string): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || size < 0 || offset + size > bytes.length) throw new TruncatedError(`Truncated ${label}`);
}

type State = { incomplete: boolean };

/** Runs one table read. A truncated table keeps the lines read so far and marks the state incomplete. */
function partial(state: State, read: () => void): void {
  try {
    read();
  } catch (error) {
    if (!(error instanceof TruncatedError)) throw error;
    state.incomplete = true;
  }
}

function u16(bytes: Buffer, offset: number, little = true): number {
  requireRange(bytes, offset, 2, "16-bit field");
  return little ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset);
}

function u32(bytes: Buffer, offset: number, little = true): number {
  requireRange(bytes, offset, 4, "32-bit field");
  return little ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
}

function u64(bytes: Buffer, offset: number, little = true): number {
  requireRange(bytes, offset, 8, "64-bit field");
  const value = little ? bytes.readBigUInt64LE(offset) : bytes.readBigUInt64BE(offset);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}

/** Printable text, control characters replaced, at most `maximum` characters. */
export function printable(value: string, maximum = 200): string {
  const text = [...value].map((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? " " : character;
  }).join("").trim();
  return text.length <= maximum ? text : `${text.slice(0, maximum - 1)}…`;
}

/** NUL-terminated string at offset, bounded by `size` and the buffer. */
function cString(bytes: Buffer, offset: number, size = 512): string {
  if (offset < 0 || offset >= bytes.length) return "";
  const limit = Math.min(bytes.length, offset + size);
  const end = bytes.indexOf(0, offset);
  return printable(bytes.toString("utf8", offset, end < 0 || end > limit ? limit : end), size);
}

export const hex = (value: number): string => `0x${value.toString(16)}`;

/** Identifies common containers and images by magic bytes, for files these parsers do not read. */
export function identify(bytes: Buffer): string | undefined {
  const at = (offset: number, text: string) => bytes.subarray(offset, offset + text.length).toString("latin1") === text;
  const magic32 = bytes.length >= 4 ? bytes.readUInt32BE(0) : 0;
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic32)) return "mach-o";
  if (magic32 === 0xcafebabe) return bytes.length >= 8 && bytes.readUInt16BE(6) >= 45 ? "java class" : "mach-o universal";
  if (at(0, "PK\x03\x04") || at(0, "PK\x05\x06")) return "zip";
  if (at(0, "\x1f\x8b")) return "gzip";
  if (at(0, "\xfd7zXZ\0")) return "xz";
  if (at(0, "BZh")) return "bzip2";
  if (magic32 === 0x28b52ffd) return "zstd";
  if (at(0, "7z\xbc\xaf\x27\x1c")) return "7z";
  if (at(0, "Rar!")) return "rar";
  if (at(257, "ustar")) return "tar";
  if (at(0, "%PDF-")) return "pdf";
  if (at(0, "\x89PNG")) return "png";
  if (at(0, "\xff\xd8\xff")) return "jpeg";
  if (at(0, "GIF8")) return "gif";
  if (at(0, "SQLite format 3\0")) return "sqlite";
  if (at(0, "dex\n")) return "dex";
  if (at(0, "\x1bLua")) return "lua bytecode";
  return undefined;
}

export function plausibleCoff(bytes: Buffer): boolean {
  if (bytes.length < 60) return false;
  const machines = new Set([0x014c, 0x0166, 0x01c0, 0x01c2, 0x01c4, 0x01f0, 0x0200, 0x5064, 0x8664, 0xaa64]);
  const sectionCount = bytes.readUInt16LE(2);
  if (!machines.has(bytes.readUInt16LE(0)) || sectionCount < 1 || sectionCount > 96 || bytes.readUInt16LE(16) !== 0) return false;
  if (20 + sectionCount * 40 > bytes.length) return false;
  for (let index = 0; index < sectionCount; index++) {
    const name = bytes.subarray(20 + index * 40, 28 + index * 40);
    if (![...name].every((value) => value === 0 || (value >= 0x20 && value <= 0x7e))) return false;
  }
  return true;
}

export function detectFormat(bytes: Buffer): Format | undefined {
  if (bytes.subarray(0, 2).toString("latin1") === "MZ") return "pe";
  if (bytes.subarray(0, 4).toString("latin1") === "\x7fELF") return "elf";
  if (bytes.subarray(0, 4).toString("latin1") === "\0asm") return "wasm";
  if (bytes.subarray(0, 8).toString("latin1") === "!<arch>\n") return "archive";
  if (plausibleCoff(bytes)) return "coff";
  return undefined;
}

const COFF_MACHINES = new Map([[0x014c, "x86"], [0x8664, "x86-64"], [0x01c0, "arm"], [0x01c4, "arm"], [0xaa64, "arm64"], [0x5064, "riscv64"]]);
const NATIVE_OS = new Map([[0x4644, "apple"], [0xadc4, "freebsd"], [0x7b79, "linux"], [0x1993, "netbsd"]]);

function coffMachine(machine: number): string {
  const direct = COFF_MACHINES.get(machine);
  if (direct) return direct;
  for (const [base, architecture] of COFF_MACHINES) {
    for (const [override, os] of NATIVE_OS) if ((base ^ override) === machine) return `${architecture}-${os}`;
  }
  return `machine=${hex(machine)}`;
}

type CoffSection = { name: string; virtualAddress: number; virtualSize: number; rawOffset: number; rawSize: number };

function sectionLine(name: string, offset: number, size: number, extra: string[] = []): string {
  return [name || "-", ...extra, `@${hex(offset)}`, `bytes=${size}`].join(" ");
}

/** COFF symbol table, shared by PE images and object files. */
function coffSymbols(bytes: Buffer, table: number, count: number, sections: CoffSection[], state: State): string[] {
  if (!table || !count) return [];
  const strings = table + count * 18;
  const lines: string[] = [];
  if (count > MAX_TABLE) state.incomplete = true;
  for (let index = 0; index < Math.min(count, MAX_TABLE); index++) {
    const base = table + index * 18;
    if (base + 18 > bytes.length) {
      state.incomplete = true;
      break;
    }
    const name = u32(bytes, base) === 0 ? cString(bytes, strings + u32(bytes, base + 4)) : cString(bytes, base, 8);
    const value = u32(bytes, base + 8);
    const section = bytes.readInt16LE(base + 12);
    const type = u16(bytes, base + 14);
    const storage = bytes[base + 16] ?? 0;
    index += bytes[base + 17] ?? 0;
    if (!name || storage === 103) continue;
    const where = section > 0 ? sections[section - 1]?.name ?? `section=${section}` : section === 0 ? "undefined" : section === -1 ? "absolute" : "debug";
    const bind = storage === 2 ? "global" : storage === 3 ? "local" : `class=${storage}`;
    lines.push(`${name} ${(type & 0x30) === 0x20 ? "func" : "data"} ${bind} ${where} ${hex(value)}`);
  }
  return lines;
}

function peModel(bytes: Buffer): Model {
  const peOffset = u32(bytes, 0x3c);
  requireRange(bytes, peOffset, 24, "PE header");
  if (bytes.subarray(peOffset, peOffset + 4).toString("latin1") !== "PE\0\0") throw new Error("Invalid PE signature");
  const coff = peOffset + 4;
  const sectionCount = u16(bytes, coff + 2);
  const optionalSize = u16(bytes, coff + 16);
  const characteristics = u16(bytes, coff + 18);
  const optional = coff + 20;
  requireRange(bytes, optional, optionalSize, "PE optional header");
  const pe32Plus = optionalSize >= 2 && u16(bytes, optional) === 0x20b;
  const state: State = { incomplete: sectionCount > 512 };
  const sections: CoffSection[] = [];
  partial(state, () => {
    for (let index = 0; index < Math.min(sectionCount, 512); index++) {
      const offset = optional + optionalSize + index * 40;
      requireRange(bytes, offset, 40, "PE section table");
      sections.push({
        name: cString(bytes, offset, 8),
        virtualSize: u32(bytes, offset + 8),
        virtualAddress: u32(bytes, offset + 12),
        rawSize: u32(bytes, offset + 16),
        rawOffset: u32(bytes, offset + 20),
      });
    }
  });
  const fileOffset = (rva: number): number | undefined => {
    const section = sections.find((item) => rva >= item.virtualAddress && rva < item.virtualAddress + Math.max(item.virtualSize, item.rawSize));
    return section ? section.rawOffset + rva - section.virtualAddress : undefined;
  };
  const directories = optional + (pe32Plus ? 112 : 96);
  const directory = (index: number) => {
    if (directories + index * 8 + 8 > optional + optionalSize) return undefined;
    const rva = u32(bytes, directories + index * 8);
    return rva && u32(bytes, directories + index * 8 + 4) ? fileOffset(rva) : undefined;
  };
  const entry = optionalSize >= 20 ? u32(bytes, optional + 16) : 0;
  const subsystem = optionalSize >= 70 ? u16(bytes, optional + 68) : 0;
  const head = [
    "pe",
    pe32Plus ? "pe32+" : "pe32",
    coffMachine(u16(bytes, coff)),
    characteristics & 0x2000 ? "dll" : "exe",
    ...(subsystem === 2 ? ["gui"] : subsystem === 3 ? ["console"] : subsystem === 10 ? ["efi"] : []),
    `entry=${hex(entry)}`,
  ];

  // One `library!function` line per import, so -m and [more] work per function.
  const imports: string[] = [];
  const importTable = directory(1);
  let thunkReads = 0;
  partial(state, () => {
    for (let index = 0; importTable !== undefined && index < 4096; index++) {
      const descriptor = importTable + index * 20;
      requireRange(bytes, descriptor, 20, "PE import table");
      const lookup = u32(bytes, descriptor) || u32(bytes, descriptor + 16);
      const nameRva = u32(bytes, descriptor + 12);
      if (!lookup && !nameRva) break;
      const library = cString(bytes, fileOffset(nameRva) ?? -1) || "-";
      const thunks = fileOffset(lookup);
      const width = pe32Plus ? 8 : 4;
      let functions = 0;
      for (let slot = 0; thunks !== undefined; slot++) {
        if (++thunkReads > MAX_IMPORTS) {
          state.incomplete = true;
          return;
        }
        const at = thunks + slot * width;
        requireRange(bytes, at, width, "PE import thunks");
        const high = pe32Plus ? u32(bytes, at + 4) : u32(bytes, at);
        const low = u32(bytes, at);
        if (!low && !high) break;
        functions++;
        if (high & 0x80000000) imports.push(`${library}!#${low & 0xffff}`);
        else imports.push(`${library}!${cString(bytes, (fileOffset(low & 0x7fffffff) ?? -3) + 2, 256)}`);
      }
      if (!functions) imports.push(library);
    }
  });

  const exports: string[] = [];
  const exportTable = directory(0);
  if (exportTable !== undefined && exportTable + 40 > bytes.length) state.incomplete = true;
  else if (exportTable !== undefined) partial(state, () => {
    const names = u32(bytes, exportTable + 24);
    const nameTable = fileOffset(u32(bytes, exportTable + 32));
    const ordinals = fileOffset(u32(bytes, exportTable + 36));
    const base = u32(bytes, exportTable + 16);
    for (let index = 0; nameTable !== undefined && index < Math.min(names, MAX_TABLE); index++) {
      requireRange(bytes, nameTable + index * 4, 4, "PE export names");
      const ordinal = ordinals !== undefined && ordinals + index * 2 + 2 <= bytes.length ? u16(bytes, ordinals + index * 2) + base : undefined;
      exports.push(`${cString(bytes, fileOffset(u32(bytes, nameTable + index * 4)) ?? -1, 256)}${ordinal === undefined ? "" : ` #${ordinal}`}`);
    }
  });

  const clrTable = directory(14);
  if (clrTable !== undefined && clrTable + 16 <= bytes.length) {
    const metadata = fileOffset(u32(bytes, clrTable + 8));
    const version = metadata !== undefined && metadata + 20 <= bytes.length && u32(bytes, metadata) === 0x424a5342
      ? cString(bytes, metadata + 16, Math.min(u32(bytes, metadata + 12), 64))
      : "";
    head.push(version ? `clr=${version}` : "clr");
  }
  const symbols = coffSymbols(bytes, u32(bytes, coff + 8), u32(bytes, coff + 12), sections, state);
  return {
    head: head.join(" "),
    sections: sections.map((section) => sectionLine(section.name, section.rawOffset, section.rawSize, [`rva=${hex(section.virtualAddress)}`])),
    symbols,
    imports,
    exports,
    incomplete: state.incomplete,
  };
}

function coffModel(bytes: Buffer): Model {
  requireRange(bytes, 0, 20, "COFF header");
  const sectionCount = u16(bytes, 2);
  const symbolTable = u32(bytes, 8);
  const symbolCount = u32(bytes, 12);
  const strings = symbolTable + symbolCount * 18;
  const state: State = { incomplete: sectionCount > 512 };
  const sections: CoffSection[] = [];
  partial(state, () => {
    for (let index = 0; index < Math.min(sectionCount, 512); index++) {
      const offset = 20 + u16(bytes, 16) + index * 40;
      requireRange(bytes, offset, 40, "COFF section table");
      const short = cString(bytes, offset, 8);
      const long = /^\/(\d+)$/.exec(short)?.[1];
      sections.push({
        name: long && symbolTable ? cString(bytes, strings + Number(long), 256) : short,
        virtualSize: 0,
        virtualAddress: 0,
        rawSize: u32(bytes, offset + 16),
        rawOffset: u32(bytes, offset + 20),
      });
    }
  });
  const symbols = coffSymbols(bytes, symbolTable, symbolCount, sections, state);
  return {
    head: `coff object ${coffMachine(u16(bytes, 0))}`,
    sections: sections.map((section) => sectionLine(section.name, section.rawOffset, section.rawSize)),
    symbols,
    incomplete: state.incomplete,
  };
}

const ELF_MACHINES = new Map([
  [3, "x86"], [8, "mips"], [20, "ppc"], [21, "ppc64"], [22, "s390"], [40, "arm"], [43, "sparcv9"], [62, "x86-64"],
  [183, "arm64"], [243, "riscv"], [247, "bpf"], [258, "loongarch"],
]);
const ELF_TYPES = new Map([[1, "relocatable"], [2, "executable"], [3, "shared"], [4, "core"]]);
const ELF_SECTION_TYPES = [
  "null", "progbits", "symtab", "strtab", "rela", "hash", "dynamic", "note", "nobits", "rel", "shlib", "dynsym",
  undefined, undefined, "init_array", "fini_array", "preinit_array", "group", "symtab_shndx", "relr",
];
const GNU_SECTION_TYPES = new Map([
  [0x6ffffff4, "gnu_sframe"], [0x6ffffff5, "gnu_attributes"], [0x6ffffff6, "gnu_hash"], [0x6ffffff7, "gnu_liblist"],
  [0x6fff4c03, "llvm_addrsig"], [0x6fff4c0c, "llvm_bb_addr_map"],
  [0x6ffffffd, "verdef"], [0x6ffffffe, "verneed"], [0x6fffffff, "versym"],
]);
const SEGMENT_TYPES = ["null", "load", "dynamic", "interp", "note", "shlib", "phdr", "tls"];
const GNU_SEGMENT_TYPES = new Map([[0x6474e550, "gnu_eh_frame"], [0x6474e551, "gnu_stack"], [0x6474e552, "gnu_relro"], [0x6474e553, "gnu_property"]]);
const SYMBOL_TYPES = ["notype", "object", "func", "section", "file", "common", "tls"];
const SYMBOL_BINDS = ["local", "global", "weak"];

function elfSectionType(type: number): string {
  return ELF_SECTION_TYPES[type] ?? GNU_SECTION_TYPES.get(type) ?? `type=${hex(type)}`;
}

function elfModel(bytes: Buffer): Model {
  const wide = bytes[4] === 2;
  if (!wide && bytes[4] !== 1) throw new Error("Unsupported ELF class");
  requireRange(bytes, 0, wide ? 64 : 52, "ELF header");
  const little = bytes[5] === 1;
  const word = (offset: number) => (wide ? u64(bytes, offset, little) : u32(bytes, offset, little));
  const type = u16(bytes, 16, little);
  const machine = u16(bytes, 18, little);
  const entry = word(24);
  const programOffset = word(wide ? 32 : 28);
  const sectionOffset = word(wide ? 40 : 32);
  const programEntrySize = u16(bytes, wide ? 54 : 42, little);
  const programCount = u16(bytes, wide ? 56 : 44, little);
  const sectionEntrySize = u16(bytes, wide ? 58 : 46, little);
  const sectionCount = u16(bytes, wide ? 60 : 48, little);
  const stringIndex = u16(bytes, wide ? 62 : 50, little);

  type Section = { nameOffset: number; type: number; address: number; offset: number; size: number; link: number; entrySize: number };
  const state: State = { incomplete: sectionCount > 4096 };
  const sections: Section[] = [];
  partial(state, () => {
    for (let index = 0; index < Math.min(sectionCount, 4096); index++) {
      const base = sectionOffset + index * sectionEntrySize;
      requireRange(bytes, base, Math.max(sectionEntrySize, wide ? 64 : 40), "ELF section header");
      sections.push({
        nameOffset: u32(bytes, base, little),
        type: u32(bytes, base + 4, little),
        address: word(base + (wide ? 16 : 12)),
        offset: word(base + (wide ? 24 : 16)),
        size: word(base + (wide ? 32 : 20)),
        link: u32(bytes, base + (wide ? 40 : 24), little),
        entrySize: word(base + (wide ? 56 : 36)),
      });
    }
  });
  const stringAt = (table: Section | undefined, offset: number) =>
    table && offset < table.size ? cString(bytes, table.offset + offset, Math.min(512, table.size - offset)) : "";
  const sectionName = (section: Section) => stringAt(sections[stringIndex], section.nameOffset);

  const symbolsOf = (table: Section) => {
    const strings = sections[table.link];
    const size = table.entrySize || (wide ? 24 : 16);
    const result: Array<{ name: string; type: string; bind: string; section: string; value: number; size: number; defined: boolean }> = [];
    partial(state, () => {
      const count = Math.floor(table.size / size);
      if (count > MAX_TABLE) state.incomplete = true;
      for (let index = 1; index < Math.min(count, MAX_TABLE); index++) {
        const base = table.offset + index * size;
        if (base + size > bytes.length) {
          state.incomplete = true;
          break;
        }
        const info = bytes[base + (wide ? 4 : 12)] ?? 0;
        const shndx = u16(bytes, base + (wide ? 6 : 14), little);
        result.push({
          name: stringAt(strings, u32(bytes, base, little)),
          type: SYMBOL_TYPES[info & 0xf] ?? `type=${info & 0xf}`,
          bind: SYMBOL_BINDS[info >> 4] ?? `bind=${info >> 4}`,
          section: shndx === 0 ? "undefined" : shndx === 0xfff1 ? "absolute" : shndx === 0xfff2 ? "common" : (sections[shndx] ? sectionName(sections[shndx]) : `section=${shndx}`),
          value: wide ? u64(bytes, base + 8, little) : u32(bytes, base + 4, little),
          size: wide ? u64(bytes, base + 16, little) : u32(bytes, base + 8, little),
          defined: shndx !== 0,
        });
      }
    });
    return result;
  };
  const symtab = sections.find((section) => section.type === 2);
  const dynsym = sections.find((section) => section.type === 11);
  const dynamicSymbols = dynsym ? symbolsOf(dynsym) : [];
  const symbolLine = (symbol: ReturnType<typeof symbolsOf>[number]) =>
    `${symbol.name} ${symbol.type} ${symbol.bind} ${symbol.section} ${hex(symbol.value)}${symbol.size ? ` size=${symbol.size}` : ""}`;

  const needed: string[] = [];
  const dynamicInfo: string[] = [];
  const dynamic = sections.find((section) => section.type === 6);
  if (dynamic) {
    const strings = sections[dynamic.link];
    const size = wide ? 16 : 8;
    for (let index = 0; index < Math.min(Math.floor(dynamic.size / size), 4096); index++) {
      const base = dynamic.offset + index * size;
      if (base + size > bytes.length) {
        state.incomplete = true;
        break;
      }
      const tag = word(base);
      const value = word(base + size / 2);
      if (tag === 0) break;
      if (tag === 1) needed.push(stringAt(strings, value));
      else if (tag === 14) dynamicInfo.push(`soname=${printable(stringAt(strings, value), 80)}`);
      else if (tag === 15 || tag === 29) dynamicInfo.push(`runpath=${printable(stringAt(strings, value), 80)}`);
    }
  }

  const segments: string[] = [];
  partial(state, () => {
    for (let index = 0; index < Math.min(programCount, 4096); index++) {
      const base = programOffset + index * programEntrySize;
      requireRange(bytes, base, Math.max(programEntrySize, wide ? 56 : 32), "ELF program header");
      const segmentType = u32(bytes, base, little);
      const flags = u32(bytes, base + (wide ? 4 : 24), little);
      const offset = word(base + (wide ? 8 : 4));
      const address = word(base + (wide ? 16 : 8));
      const fileSize = word(base + (wide ? 32 : 16));
      const memorySize = word(base + (wide ? 40 : 20));
      const rwx = `${flags & 4 ? "r" : "-"}${flags & 2 ? "w" : "-"}${flags & 1 ? "x" : "-"}`;
      const name = SEGMENT_TYPES[segmentType] ?? GNU_SEGMENT_TYPES.get(segmentType) ?? `type=${hex(segmentType)}`;
      const interpreter = segmentType === 3 ? ` ${cString(bytes, offset, fileSize)}` : "";
      segments.push(`${name} ${rwx} @${hex(offset)} bytes=${fileSize} vaddr=${hex(address)}${memorySize !== fileSize ? ` mem=${memorySize}` : ""}${interpreter}`);
    }
  });

  const interp = sections.some((section) => sectionName(section) === ".interp");
  const head = [
    `elf${wide ? 64 : 32}`,
    little ? "le" : "be",
    type === 3 && interp ? "pie" : ELF_TYPES.get(type) ?? `type=${type}`,
    ELF_MACHINES.get(machine) ?? `machine=${machine}`,
    ...(entry ? [`entry=${hex(entry)}`] : []),
    ...dynamicInfo,
    // Only the count: names can run to thousands of tokens, and --imports lists them one per line.
    ...(needed.length ? [`needs=${needed.length}`] : []),
  ];
  return {
    head: head.join(" "),
    sections: sections
      .filter((section, index) => index > 0 || section.type !== 0)
      .map((section) => sectionLine(sectionName(section), section.offset, section.size, [elfSectionType(section.type), ...(section.address && section.address !== section.offset ? [`addr=${hex(section.address)}`] : [])])),
    segments,
    symbols: [...(symtab ? symbolsOf(symtab) : dynamicSymbols)].filter((symbol) => symbol.name).map(symbolLine),
    imports: [
      ...needed.map((library) => `needs ${library}`),
      ...dynamicSymbols.filter((symbol) => !symbol.defined && symbol.name).map((symbol) => `${symbol.name} ${symbol.type} ${symbol.bind}`),
    ],
    exports: dynamicSymbols.filter((symbol) => symbol.defined && symbol.bind !== "local" && symbol.name).map(symbolLine),
    incomplete: state.incomplete,
  };
}

/** A long member name ends at "/\n" (GNU) or NUL (MSVC), whichever comes first. */
function longName(names: Buffer, start: number): string {
  const ends = [names.indexOf("/\n", start), names.indexOf(0, start), names.indexOf("\n", start)].filter((end) => end >= 0);
  return printable(names.toString("utf8", start, ends.length ? Math.min(...ends) : undefined));
}

function archiveModel(bytes: Buffer): Model {
  const members: string[] = [];
  const symbols: string[] = [];
  const state: State = { incomplete: false };
  let longNames: Buffer | undefined;
  let symbolTables = 0;
  let offset = 8;
  while (offset < bytes.length) {
    // Only newline padding may follow the last member; anything else is a cut header.
    if (offset + 60 > bytes.length) {
      state.incomplete = bytes.subarray(offset).some((byte) => byte !== 0x0a);
      break;
    }
    if (members.length >= MAX_TABLE) {
      state.incomplete = true;
      break;
    }
    const rawName = bytes.toString("latin1", offset, offset + 16).trim();
    const size = Number(bytes.toString("latin1", offset + 48, offset + 58).trim());
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid archive member size at ${hex(offset)}; --hex ${hex(offset)}:60 shows the header`);
    const data = offset + 60;
    const available = Math.min(size, bytes.length - data);
    let name: string;
    if (rawName === "/" || rawName === "/SYM64/") {
      name = rawName === "/" ? "<symbols>" : "<symbols64>";
      // MSVC writes a second "/" member in another layout; the first holds the same names.
      if (symbolTables++ === 0 || rawName === "/SYM64/") {
        const width = rawName === "/" ? 4 : 8;
        const count = available < width ? 0 : width === 4 ? bytes.readUInt32BE(data) : Number(bytes.readBigUInt64BE(data));
        let cursor = data + width + count * width;
        if (available < width || cursor > data + available) state.incomplete = true;
        for (let index = 0; index < Math.min(count, MAX_TABLE) && cursor < data + available; index++) {
          const end = bytes.indexOf(0, cursor);
          const stop = end < 0 || end > data + available ? data + available : end;
          symbols.push(printable(bytes.toString("utf8", cursor, stop), 512));
          cursor = stop + 1;
        }
      }
    } else if (rawName === "//") {
      name = "<names>";
      longNames = bytes.subarray(data, data + available);
    } else {
      const longOffset = /^\/(\d+)$/.exec(rawName)?.[1];
      name = longOffset && longNames ? longName(longNames, Number(longOffset)) : printable(rawName.replace(/\/$/, ""));
    }
    members.push(sectionLine(name, data, available));
    if (available < size) {
      state.incomplete = true;
      break;
    }
    offset = data + size + (size % 2);
  }
  return { head: `archive members=${members.length}`, sections: members, symbols, incomplete: state.incomplete };
}

function leb(bytes: Buffer, start: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let next = start;
  for (let count = 0; count < 10; count++) {
    requireRange(bytes, next, 1, "LEB128 value");
    const byte = bytes[next++] as number;
    value += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return { value, next };
    shift += 7;
  }
  throw new Error("Oversized LEB128 value");
}

function wasmName(bytes: Buffer, start: number): { value: string; next: number } {
  const length = leb(bytes, start);
  requireRange(bytes, length.next, length.value, "WebAssembly name");
  return { value: printable(bytes.toString("utf8", length.next, length.next + length.value), 256), next: length.next + length.value };
}

const WASM_SECTIONS = ["custom", "type", "import", "function", "table", "memory", "global", "export", "start", "element", "code", "data", "data-count", "tag"];
const WASM_KINDS = ["func", "table", "memory", "global", "tag"];

function wasmModel(bytes: Buffer): Model {
  const sections: string[] = [];
  const imports: string[] = [];
  const exports: string[] = [];
  const state: State = { incomplete: false };
  let offset = 8;
  partial(state, () => {
    while (offset < bytes.length && sections.length < 4096) {
      const id = bytes[offset++] as number;
      const size = leb(bytes, offset);
      const start = size.next;
      requireRange(bytes, start, size.value, "WebAssembly section");
      let name = WASM_SECTIONS[id] ?? `id=${id}`;
      if (id === 0 && size.value) name = `custom ${wasmName(bytes, start).value}`;
      if (id === 2 || id === 7) {
        const count = leb(bytes, start);
        let cursor = count.next;
        for (let index = 0; index < Math.min(count.value, MAX_TABLE); index++) {
          if (id === 2) {
            const module = wasmName(bytes, cursor);
            const field = wasmName(bytes, module.next);
            const kind = bytes[field.next] ?? 0;
            cursor = field.next + 1;
            if (kind === 0 || kind === 4) cursor = leb(bytes, cursor + (kind === 4 ? 1 : 0)).next;
            else if (kind === 3) cursor += 2;
            else {
              if (kind === 1) cursor++;
              const flags = bytes[cursor++] ?? 0;
              cursor = leb(bytes, cursor).next;
              if (flags & 1) cursor = leb(bytes, cursor).next;
            }
            imports.push(`${module.value}.${field.value} ${WASM_KINDS[kind] ?? `kind=${kind}`}`);
          } else {
            const field = wasmName(bytes, cursor);
            const kind = bytes[field.next] ?? 0;
            const index2 = leb(bytes, field.next + 1);
            cursor = index2.next;
            exports.push(`${field.value} ${WASM_KINDS[kind] ?? `kind=${kind}`} ${index2.value}`);
          }
        }
      }
      sections.push(sectionLine(name, start, size.value));
      offset = start + size.value;
    }
  });
  const version = bytes.length >= 8 ? bytes.readUInt32LE(4) : 0;
  return { head: `wasm version=${version}`, sections, imports, exports, incomplete: state.incomplete || offset < bytes.length };
}

function model(bytes: Buffer, format: Format): Model {
  if (format === "pe") return peModel(bytes);
  if (format === "coff") return coffModel(bytes);
  if (format === "elf") return elfModel(bytes);
  if (format === "archive") return archiveModel(bytes);
  return wasmModel(bytes);
}

/** A file cut inside its main header still names its format, with every view empty and [incomplete]. */
export function parse(bytes: Buffer, format: Format): Model {
  try {
    return model(bytes, format);
  } catch (error) {
    if (!(error instanceof TruncatedError)) throw error;
    const empty = (applies: boolean) => (applies ? [] : undefined);
    return {
      head: `${format} bytes=${bytes.length}`,
      sections: [],
      segments: empty(format === "elf"),
      symbols: [],
      imports: empty(format !== "coff" && format !== "archive"),
      exports: empty(format !== "coff" && format !== "archive"),
      incomplete: true,
    };
  }
}

/** Printable ASCII runs of at least `minimum` characters, as `offset text`. */
export function* strings(bytes: Buffer, minimum: number): Generator<string> {
  let start = -1;
  for (let index = 0; index <= bytes.length; index++) {
    const byte = bytes[index];
    const text = byte !== undefined && ((byte >= 0x20 && byte <= 0x7e) || byte === 9);
    if (text) {
      if (start < 0) start = index;
      continue;
    }
    if (start >= 0) {
      // Leading and trailing blanks are dropped, so the offset is the first printed character and blank runs print nothing.
      const run = bytes.toString("latin1", start, index);
      const lead = run.length - run.trimStart().length;
      const text = run.trim();
      if (text.length >= minimum) yield `${hex(start + lead)} ${printable(text, 200)}`;
    }
    start = -1;
  }
}

/** Classic hex dump lines: offset, 16 bytes in hex, then printable ASCII. */
export function hexDump(bytes: Buffer, offset: number, length: number): string[] {
  const lines: string[] = [];
  const end = Math.min(bytes.length, offset + length);
  for (let row = offset; row < end; row += 16) {
    const chunk = bytes.subarray(row, Math.min(row + 16, end));
    const hexText = [...chunk].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
    const ascii = [...chunk].map((byte) => (byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".")).join("");
    lines.push(`${row.toString(16).padStart(8, "0")}  ${hexText.padEnd(47)}  ${ascii}`);
  }
  return lines;
}
