// Mach-O: thin 32- and 64-bit files of either byte order, and universal (fat) files with 32- or 64-bit headers.
import { cStringUntil, hex, NAME_CHARACTERS, type Model, partial, printable, requireRange, sectionLine, sleb, type State, TruncatedError, u8, u32, u64, uleb } from "./read.ts";

const CPUS = new Map([
  [7, "x86"], [0x01000007, "x86-64"], [12, "arm"], [0x0100000c, "arm64"], [0x0200000c, "arm64_32"], [18, "ppc"], [0x01000012, "ppc64"],
]);
const ARM_SUBTYPES = new Map([[6, "armv6"], [7, "armv5"], [9, "armv7"], [10, "armv7f"], [11, "armv7s"], [12, "armv7k"], [13, "armv8"], [14, "armv6m"], [15, "armv7m"], [16, "armv7em"]]);
const FILE_TYPES = ["", "object", "executable", "fvmlib", "core", "preload", "dylib", "dylinker", "bundle", "dylib-stub", "dsym", "kext", "fileset"];
const PLATFORMS = [
  "", "macos", "ios", "tvos", "watchos", "bridgeos", "maccatalyst", "ios-simulator", "tvos-simulator", "watchos-simulator", "driverkit", "visionos", "visionos-simulator",
];
const VERSION_MIN = new Map([[0x24, "macos"], [0x25, "ios"], [0x27, "watchos"], [0x2f, "tvos"]]);
const DYLIB_KINDS = new Map([[0xc, ""], [0x80000018, "weak"], [0x8000001f, "reexport"], [0x20, "lazy"], [0x80000023, "upward"]]);
const SECTION_TYPES = [
  "", "zerofill", "cstrings", "4byte_literals", "8byte_literals", "literal_pointers", "non_lazy_pointers", "lazy_pointers", "stubs",
  "init_pointers", "term_pointers", "coalesced", "gb_zerofill", "interposing", "16byte_literals", "dtrace_dof", "lazy_dylib_pointers",
  "tls", "tls_zerofill", "tls_variables", "tls_pointers", "tls_init_pointers", "init_offsets",
];
const INSTRUCTIONS = 0x80000400;
const TWO_LEVEL = 0x80;
const FAT = 0xcafebabe;
const FAT64 = 0xcafebabf;

function cpuName(type: number, subtype: number): string {
  const sub = subtype & 0xffffff;
  if (type === 0x01000007 && sub === 8) return "x86-64h";
  if (type === 0x0100000c && sub === 2) return "arm64e";
  return (type === 12 ? ARM_SUBTYPES.get(sub) : undefined) ?? CPUS.get(type) ?? `cpu=${hex(type)}`;
}

/** Byte order and width of a thin Mach-O header, or undefined. */
function thinMagic(bytes: Buffer): { little: boolean; wide: boolean } | undefined {
  if (bytes.length < 4) return undefined;
  const little = bytes.readUInt32LE(0);
  const big = bytes.readUInt32BE(0);
  if (little === 0xfeedface || little === 0xfeedfacf) return { little: true, wide: little === 0xfeedfacf };
  if (big === 0xfeedface || big === 0xfeedfacf) return { little: false, wide: big === 0xfeedfacf };
  return undefined;
}

/** True for thin Mach-O files and universal files. A Java class shares the universal magic but has a major version of 45 or more where a universal file counts its slices. */
export function isMacho(bytes: Buffer): boolean {
  if (thinMagic(bytes)) return true;
  const magic = bytes.length >= 8 ? bytes.readUInt32BE(0) : 0;
  return magic === FAT64 || (magic === FAT && bytes.readUInt16BE(6) < 45);
}

const version = (value: number): string => `${value >>> 16}.${(value >> 8) & 0xff}${value & 0xff ? `.${value & 0xff}` : ""}`;
/** The last path component: `/usr/lib/libSystem.B.dylib` becomes `libSystem.B.dylib`. */
const leaf = (path: string): string => path.slice(path.lastIndexOf("/") + 1) || path;

type Segment = { name: string; address: number; memorySize: number; offset: number; fileSize: number; protection: number };
type Section = { name: string; address: number; size: number; offset: number; flags: number };
type Range = { offset: number; size: number };

type Thin = {
  little: boolean;
  wide: boolean;
  cpu: string;
  fileType: number;
  flags: number;
  segments: Segment[];
  sections: Section[];
  dylibs: Array<{ path: string; kind: string }>;
  rpaths: string[];
  id?: string;
  entry?: number;
  entryOffset?: number;
  platform?: string;
  signed: boolean;
  encrypted: boolean;
  symtab?: { symbols: number; count: number; strings: number; stringSize: number };
  bind?: Range;
  lazyBind?: Range;
  exportTrie?: Range;
  chainedFixups?: Range;
};

/** Reads the header and load commands. A cut header throws; a cut command list keeps what was read. */
function loadCommands(bytes: Buffer, state: State): Thin {
  const magic = thinMagic(bytes);
  if (!magic) throw new Error("Not a Mach-O file: the magic number does not match; --hex 0:32 shows the header");
  const { little, wide } = magic;
  requireRange(bytes, 0, wide ? 32 : 28, "Mach-O header");
  const word = (offset: number) => (wide ? u64(bytes, offset, little) : u32(bytes, offset, little));
  const thin: Thin = {
    little,
    wide,
    cpu: cpuName(u32(bytes, 4, little), u32(bytes, 8, little)),
    fileType: u32(bytes, 12, little),
    flags: u32(bytes, 24, little),
    segments: [],
    sections: [],
    dylibs: [],
    rpaths: [],
    signed: false,
    encrypted: false,
  };
  const count = u32(bytes, 16, little);
  let at = wide ? 32 : 28;
  for (let index = 0; index < count; index++) {
    if (at + 8 > bytes.length) {
      state.incomplete = true;
      break;
    }
    const command = u32(bytes, at, little);
    const size = u32(bytes, at + 4, little);
    if (size < 8) {
      state.incomplete = true;
      break;
    }
    const base = at;
    const end = base + size;
    // A string named by offset inside its own command.
    const text = (field: number) => {
      const offset = u32(bytes, base + field, little);
      return printable(cStringUntil(bytes, base + offset, end).value, NAME_CHARACTERS);
    };
    // A 16-byte name field, NUL-padded unless the name fills it.
    const fixedName = (start: number) => printable(bytes.toString("latin1", start, start + 16).replace(/\0.*$/s, ""), 16);
    partial(state, () => {
      requireRange(bytes, base, size, "Mach-O load command");
      if (command === 0x1 || command === 0x19) {
        const sectionAt = base + (wide ? 72 : 56);
        thin.segments.push({
          name: fixedName(base + 8),
          address: word(base + 24),
          memorySize: word(base + (wide ? 32 : 28)),
          offset: word(base + (wide ? 40 : 32)),
          fileSize: word(base + (wide ? 48 : 36)),
          protection: u32(bytes, base + (wide ? 60 : 44), little),
        });
        const sections = u32(bytes, base + (wide ? 64 : 48), little);
        const sectionSize = wide ? 80 : 68;
        for (let item = 0; item < sections; item++) {
          const section = sectionAt + item * sectionSize;
          if (section + sectionSize > end) throw new TruncatedError("Truncated Mach-O section");
          thin.sections.push({
            name: `${fixedName(section + 16)},${fixedName(section)}`,
            address: word(section + 32),
            size: word(section + (wide ? 40 : 36)),
            offset: u32(bytes, section + (wide ? 48 : 40), little),
            flags: u32(bytes, section + (wide ? 64 : 56), little),
          });
        }
      } else if (DYLIB_KINDS.has(command)) thin.dylibs.push({ path: text(8), kind: DYLIB_KINDS.get(command) ?? "" });
      else if (command === 0xd) thin.id = text(8);
      else if (command === 0x8000001c) thin.rpaths.push(text(8));
      else if (command === 0x2) {
        thin.symtab = { symbols: u32(bytes, base + 8, little), count: u32(bytes, base + 12, little), strings: u32(bytes, base + 16, little), stringSize: u32(bytes, base + 20, little) };
      } else if (command === 0x80000028) thin.entryOffset = u64(bytes, base + 8, little);
      else if (command === 0x5) thin.entry = threadEntry(bytes, base, thin.cpu, little);
      else if (command === 0x1d) thin.signed = true;
      else if (command === 0x21 || command === 0x2c) thin.encrypted ||= u32(bytes, base + 16, little) !== 0;
      else if (command === 0x32) thin.platform = `${PLATFORMS[u32(bytes, base + 8, little)] || `platform${u32(bytes, base + 8, little)}`}=${version(u32(bytes, base + 12, little))}`;
      else if (VERSION_MIN.has(command)) thin.platform ??= `${VERSION_MIN.get(command)}=${version(u32(bytes, base + 8, little))}`;
      else if (command === 0x22 || command === 0x80000022) {
        const range = (field: number): Range => ({ offset: u32(bytes, base + field, little), size: u32(bytes, base + field + 4, little) });
        thin.bind = range(16);
        thin.lazyBind = range(32);
        thin.exportTrie ??= range(40);
      } else if (command === 0x80000033) thin.exportTrie = { offset: u32(bytes, base + 8, little), size: u32(bytes, base + 12, little) };
      else if (command === 0x80000034) thin.chainedFixups = { offset: u32(bytes, base + 8, little), size: u32(bytes, base + 12, little) };
    });
    at = end;
  }
  if (thin.entryOffset !== undefined) thin.entry = imageBase(thin) + thin.entryOffset;
  return thin;
}

/** The program counter of an LC_UNIXTHREAD state, for the CPUs whose register layout is known. */
function threadEntry(bytes: Buffer, base: number, cpu: string, little: boolean): number | undefined {
  const flavor = u32(bytes, base + 8, little);
  const registers = base + 16;
  if (cpu.startsWith("x86-64") && flavor === 4) return u64(bytes, registers + 16 * 8, little);
  if (cpu.startsWith("arm64") && flavor === 6) return u64(bytes, registers + 32 * 8, little);
  if (cpu === "x86" && flavor === 1) return u32(bytes, registers + 10 * 4, little);
  if (cpu.startsWith("arm") && flavor === 1) return u32(bytes, registers + 15 * 4, little);
  if (cpu === "ppc" && flavor === 1) return u32(bytes, registers, little);
  return undefined;
}

/** The address the mach header loads at: the segment that maps file offset 0. */
function imageBase(thin: Thin): number {
  return thin.segments.find((segment) => segment.offset === 0 && segment.fileSize > 0)?.address ?? 0;
}

function thinHead(thin: Thin): string {
  return [
    `mach-o${thin.wide ? 64 : 32}`,
    thin.little ? "le" : "be",
    FILE_TYPES[thin.fileType] ?? `type=${thin.fileType}`,
    thin.cpu,
    ...(thin.entry ? [`entry=${hex(thin.entry)}`] : []),
    ...(thin.platform ? [thin.platform] : []),
    ...(thin.id ? [`id=${printable(thin.id, 80)}`] : []),
    ...thin.rpaths.map((path) => `rpath=${printable(path, 80)}`),
    // Only the count, as for ELF: --imports lists them.
    ...(thin.dylibs.length ? [`needs=${thin.dylibs.length}`] : []),
    ...(thin.signed ? ["signed"] : []),
    ...(thin.encrypted ? ["encrypted"] : []),
  ].join(" ");
}

/** A whole thin file: header, sections, segments, symbols, imports and exports. `base` is the slice's offset in a universal file. */
function thinModel(bytes: Buffer, base: number): Model {
  const state: State = { incomplete: false };
  const thin = loadCommands(bytes, state);
  const { little, wide } = thin;
  const sectionOf = (address: number) => thin.sections.find((section) => address >= section.address && address < section.address + section.size);
  const kindOf = (section: Section | undefined) => (section && section.flags & INSTRUCTIONS ? "func" : "data");
  const library = (ordinal: number) => {
    const dylib = thin.dylibs[ordinal - 1];
    if (dylib) return leaf(dylib.path);
    return ordinal === 0 ? "<self>" : ordinal === -1 ? "<executable>" : ordinal === -2 ? "<flat>" : ordinal === -3 ? "<weak>" : `<ordinal ${ordinal}>`;
  };

  const symbols: string[] = [];
  const undefinedSymbols: string[] = [];
  const definedExternal: string[] = [];
  const symtab = thin.symtab;
  if (symtab) {
    const size = wide ? 16 : 12;
    const stringsEnd = symtab.strings + symtab.stringSize;
    if (stringsEnd > bytes.length) state.incomplete = true;
    const nameAt = (offset: number) => {
      if (offset === 0 || offset >= symtab.stringSize) return "";
      const start = symtab.strings + offset;
      const stop = bytes.indexOf(0, start);
      const end = Math.min(bytes.length, stringsEnd);
      return printable(bytes.toString("utf8", start, stop < 0 || stop > end ? end : stop), NAME_CHARACTERS);
    };
    for (let index = 0; index < symtab.count; index++) {
      const at = symtab.symbols + index * size;
      if (at + size > bytes.length) {
        state.incomplete = true;
        break;
      }
      const type = u8(bytes, at + 4);
      // Debugger (stab) entries are not symbols of the program.
      if (type & 0xe0) continue;
      const name = nameAt(u32(bytes, at, little));
      if (!name) continue;
      const sectionIndex = u8(bytes, at + 5);
      const description = little ? bytes.readUInt16LE(at + 6) : bytes.readUInt16BE(at + 6);
      const value = wide ? u64(bytes, at + 8, little) : u32(bytes, at + 8, little);
      const kind = type & 0x0e;
      const external = (type & 0x01) !== 0;
      const privateExternal = (type & 0x10) !== 0;
      const weak = kind === 0 ? (description & 0x40) !== 0 : (description & 0x80) !== 0;
      const bind = weak ? "weak" : privateExternal ? "private" : external ? "global" : "local";
      if (kind === 0) {
        if (external && value) {
          symbols.push(`${name} data ${bind} common 0x0 size=${value}`);
          continue;
        }
        const ordinal = (description >> 8) & 0xff;
        const signed = ordinal >= 0xfe ? ordinal - 0x100 : ordinal;
        const from = thin.flags & TWO_LEVEL ? library(signed) : undefined;
        symbols.push(`${name} notype ${bind} undefined 0x0${from ? ` from=${from}` : ""}`);
        if (external) undefinedSymbols.push(`${from ? `${from}!` : ""}${name}${weak ? " weak" : ""}`);
        continue;
      }
      const section = kind === 0xe ? thin.sections[sectionIndex - 1] : undefined;
      const where = kind === 0xe ? section?.name ?? `section=${sectionIndex}` : kind === 0x2 ? "absolute" : kind === 0xa ? "indirect" : kind === 0xc ? "prebound" : `type=${hex(kind)}`;
      const line = `${name} ${kind === 0xe ? kindOf(section) : "notype"} ${bind} ${where} ${hex(value)}`;
      symbols.push(line);
      if (external && !privateExternal) definedExternal.push(line);
    }
  }

  const needs = thin.dylibs.map((dylib) => `needs ${dylib.path}${dylib.kind ? ` ${dylib.kind}` : ""}`);
  const bound: string[] = [];
  const bindRange = (range: Range | undefined): Range | undefined => {
    if (!range?.size) return undefined;
    if (range.offset + range.size > bytes.length) state.incomplete = true;
    return range;
  };
  const chained = bindRange(thin.chainedFixups);
  if (chained) partial(state, () => chainedImports(bytes, chained, little, (ordinal, name, weak) => bound.push(`${library(ordinal)}!${name}${weak ? " weak" : ""}`)));
  for (const [range, lazy] of [[bindRange(thin.bind), false], [bindRange(thin.lazyBind), true]] as const) {
    if (range) partial(state, () => bindOpcodes(bytes, range, lazy, (ordinal, name, weak) => bound.push(`${library(ordinal)}!${name}${weak ? " weak" : ""}`)));
  }
  const imports = [...needs, ...new Set(chained || thin.bind?.size || thin.lazyBind?.size ? bound : undefinedSymbols)];

  const exports: string[] = [];
  const trie = bindRange(thin.exportTrie);
  if (trie) {
    const start = imageBase(thin);
    exportTrie(bytes, trie, state, (name, flags, address, reexport) => {
      const bind = flags & 0x4 ? "weak" : "global";
      if (reexport) exports.push(`${name} reexport ${library(reexport.ordinal)}!${reexport.name || name}`);
      else if ((flags & 3) === 2) exports.push(`${name} notype ${bind} absolute ${hex(address)}`);
      else {
        const section = sectionOf(start + address);
        exports.push(`${name} ${(flags & 3) === 1 ? "tls" : kindOf(section)} ${bind} ${section?.name ?? "-"} ${hex(start + address)}${flags & 0x10 ? " resolver" : ""}`);
      }
    });
  } else exports.push(...definedExternal);

  return {
    head: thinHead(thin),
    sections: thin.sections.map((section) => {
      const type = SECTION_TYPES[section.flags & 0xff] ?? `type=${section.flags & 0xff}`;
      const zerofill = [1, 12, 18].includes(section.flags & 0xff);
      return sectionLine(section.name, zerofill ? 0 : base + section.offset, section.size, [...(type ? [type] : []), `addr=${hex(section.address)}`]);
    }),
    segments: thin.segments.map((segment) => {
      const rwx = `${segment.protection & 1 ? "r" : "-"}${segment.protection & 2 ? "w" : "-"}${segment.protection & 4 ? "x" : "-"}`;
      const memory = segment.memorySize !== segment.fileSize ? ` mem=${segment.memorySize}` : "";
      return `${segment.name || "-"} ${rwx} @${hex(base + segment.offset)} bytes=${segment.fileSize} vaddr=${hex(segment.address)}${memory}`;
    }),
    symbols,
    imports,
    exports,
    incomplete: state.incomplete,
  };
}

type Bound = (ordinal: number, name: string, weak: boolean) => void;

/** The imports table of LC_DYLD_CHAINED_FIXUPS: each entry names a symbol and the library ordinal it binds to. */
function chainedImports(bytes: Buffer, range: Range, little: boolean, bound: Bound): void {
  const at = range.offset;
  const end = range.offset + range.size;
  const imports = at + u32(bytes, at + 8, little);
  const names = at + u32(bytes, at + 12, little);
  const count = u32(bytes, at + 16, little);
  const format = u32(bytes, at + 20, little);
  if (u32(bytes, at + 24, little) !== 0) throw new TruncatedError("Compressed chained-fixup names");
  const width = format === 1 ? 4 : format === 2 ? 8 : format === 3 ? 16 : 0;
  if (!width) throw new TruncatedError("Unknown chained-fixup import format");
  for (let index = 0; index < count; index++) {
    const entry = imports + index * width;
    if (entry + width > end) throw new TruncatedError("Truncated chained-fixup imports");
    const low = u32(bytes, entry, little);
    const wide = format === 3;
    const ordinal = wide ? low & 0xffff : low & 0xff;
    const signed = ordinal >= (wide ? 0xfff0 : 0xf0) ? ordinal - (wide ? 0x10000 : 0x100) : ordinal;
    const weak = ((low >>> (wide ? 16 : 8)) & 1) !== 0;
    const nameOffset = wide ? u32(bytes, entry + 4, little) : low >>> 9;
    bound(signed, printable(cStringUntil(bytes, names + nameOffset, end).value, NAME_CHARACTERS), weak);
  }
}

/** Bind or lazy-bind opcodes from LC_DYLD_INFO: only the symbol names and their library ordinals are kept. */
function bindOpcodes(bytes: Buffer, range: Range, lazy: boolean, bound: Bound): void {
  const end = Math.min(bytes.length, range.offset + range.size);
  let ordinal = 0;
  let name = "";
  let weak = false;
  let at = range.offset;
  const skip = () => {
    at = uleb(bytes, at).next;
  };
  const record = () => bound(ordinal, name, weak);
  while (at < end) {
    const byte = u8(bytes, at++);
    const immediate = byte & 0x0f;
    switch (byte & 0xf0) {
      case 0x00:
        // DONE ends a bind stream; the lazy stream holds one DONE after each entry.
        if (!lazy) return;
        break;
      case 0x10:
        ordinal = immediate;
        break;
      case 0x20: {
        const value = uleb(bytes, at);
        ordinal = value.value;
        at = value.next;
        break;
      }
      case 0x30:
        ordinal = immediate === 0 ? 0 : (immediate | 0xf0) - 0x100;
        break;
      case 0x40: {
        const text = cStringUntil(bytes, at, end);
        name = printable(text.value, NAME_CHARACTERS);
        weak = (immediate & 1) !== 0;
        at = text.next;
        break;
      }
      case 0x50:
        break;
      case 0x60:
        at = sleb(bytes, at).next;
        break;
      case 0x70:
      case 0x80:
        skip();
        break;
      case 0x90:
      case 0xb0:
        record();
        break;
      case 0xa0:
        skip();
        record();
        break;
      case 0xc0:
        skip();
        skip();
        record();
        break;
      case 0xd0:
        if (immediate === 0) skip();
        break;
      default:
        throw new TruncatedError(`Unknown bind opcode ${hex(byte)}`);
    }
  }
}

type Exported = (name: string, flags: number, address: number, reexport?: { ordinal: number; name: string }) => void;

/** Walks an export trie depth first. A node reached twice or outside the trie marks the model incomplete and is skipped, so a looping trie ends. */
function exportTrie(bytes: Buffer, range: Range, state: State, exported: Exported): void {
  const end = Math.min(bytes.length, range.offset + range.size);
  const seen = new Set<number>();
  const pending: Array<{ node: number; prefix: string }> = [{ node: 0, prefix: "" }];
  while (pending.length) {
    const { node, prefix } = pending.pop() as { node: number; prefix: string };
    if (node >= range.size || seen.has(node)) {
      state.incomplete = true;
      continue;
    }
    seen.add(node);
    partial(state, () => {
      const terminal = uleb(bytes, range.offset + node);
      let at = terminal.next;
      if (terminal.value) {
        const flags = uleb(bytes, at);
        const name = printable(prefix, NAME_CHARACTERS);
        if (flags.value & 0x8) {
          const ordinal = uleb(bytes, flags.next);
          exported(name, flags.value, 0, { ordinal: ordinal.value, name: printable(cStringUntil(bytes, ordinal.next, end).value, NAME_CHARACTERS) });
        } else exported(name, flags.value, uleb(bytes, flags.next).value);
        at = terminal.next + terminal.value;
      }
      if (at >= end) throw new TruncatedError("Truncated export trie");
      const children = u8(bytes, at++);
      const next: Array<{ node: number; prefix: string }> = [];
      for (let index = 0; index < children; index++) {
        const label = cStringUntil(bytes, at, end);
        const child = uleb(bytes, label.next);
        at = child.next;
        // Names print at most NAME_CHARACTERS long, so a deep trie cannot grow its prefixes without end.
        next.push({ node: child.value, prefix: (prefix + label.value).slice(0, NAME_CHARACTERS + 1) });
      }
      pending.push(...next.reverse());
    });
  }
}

type Slice = { arch: string; cpu: number; offset: number; size: number };

function fatSlices(bytes: Buffer, state: State): Slice[] {
  const wide = bytes.readUInt32BE(0) === FAT64;
  const width = wide ? 32 : 20;
  const count = u32(bytes, 4, false);
  const slices: Slice[] = [];
  for (let index = 0; index < count; index++) {
    const at = 8 + index * width;
    if (at + width > bytes.length) {
      state.incomplete = true;
      break;
    }
    const cpu = u32(bytes, at, false);
    slices.push({
      arch: cpuName(cpu, u32(bytes, at + 4, false)),
      cpu,
      offset: wide ? u64(bytes, at + 8, false) : u32(bytes, at + 8, false),
      size: wide ? u64(bytes, at + 16, false) : u32(bytes, at + 12, false),
    });
  }
  return slices;
}

const sameArch = (wanted: string, arch: string) => wanted.toLowerCase().replace(/_/g, "-") === arch.replace(/_/g, "-");

/** `--arch` picks a slice by name; otherwise arm64, then x86-64, then the first slice. */
function chooseSlice(slices: Slice[], arch: string | undefined): Slice | undefined {
  if (arch !== undefined) {
    const slice = slices.find((item) => sameArch(arch, item.arch));
    if (!slice) throw new Error(`No ${arch} slice; this universal file holds ${slices.map((item) => item.arch).join(", ") || "no slices"}`);
    return slice;
  }
  return slices.find((item) => item.cpu === 0x0100000c) ?? slices.find((item) => item.cpu === 0x01000007) ?? slices[0];
}

/**
 * Reads a thin file, or one slice of a universal file. Without `arch` the universal default view lists the slices.
 * `archive` reads a slice that holds a static library.
 */
export function machoModel(bytes: Buffer, arch: string | undefined, archive: (bytes: Buffer, base: number) => Model): Model {
  const magic = bytes.length >= 4 ? bytes.readUInt32BE(0) : 0;
  if (magic !== FAT && magic !== FAT64) {
    const model = thinModel(bytes, 0);
    const cpu = model.head.split(" ")[3] ?? "";
    if (arch !== undefined && !sameArch(arch, cpu)) throw new Error(`No ${arch} slice; this is a thin ${cpu} file`);
    return model;
  }
  requireRange(bytes, 0, 8, "universal header");
  const state: State = { incomplete: false };
  const slices = fatSlices(bytes, state);
  const chosen = chooseSlice(slices, arch);
  const sliceBytes = (slice: Slice) => {
    if (slice.offset + slice.size > bytes.length) state.incomplete = true;
    return bytes.subarray(Math.min(slice.offset, bytes.length), Math.min(slice.offset + slice.size, bytes.length));
  };
  const read = (slice: Slice): Model => {
    const data = sliceBytes(slice);
    if (data.subarray(0, 8).toString("latin1") === "!<arch>\n") return archive(data, slice.offset);
    if (!thinMagic(data)) return { head: `unknown slice format bytes=${data.length}`, sections: [], incomplete: true };
    try {
      return thinModel(data, slice.offset);
    } catch (error) {
      if (!(error instanceof TruncatedError)) throw error;
      return { head: `mach-o bytes=${data.length}`, sections: [], segments: [], symbols: [], imports: [], exports: [], incomplete: true };
    }
  };
  const model: Model = chosen ? read(chosen) : { head: "", sections: [], segments: [], symbols: [], imports: [], exports: [] };
  const head = `mach-o universal slices=${slices.length}${chosen ? ` arch=${chosen.arch}; ${model.head}` : ""}`;
  if (arch !== undefined) return { ...model, head, incomplete: state.incomplete || model.incomplete };
  const listing = slices.map((slice) => {
    const data = sliceBytes(slice);
    const magicOf = thinMagic(data);
    const type = data.subarray(0, 8).toString("latin1") === "!<arch>\n" ? "archive" : magicOf && data.length >= 16 ? FILE_TYPES[u32(data, 12, magicOf.little)] ?? "mach-o" : "unknown";
    return sectionLine(slice.arch, slice.offset, data.length, [type]);
  });
  return { ...model, head, sections: listing, incomplete: state.incomplete || model.incomplete };
}
