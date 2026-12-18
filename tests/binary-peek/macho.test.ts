// Mach-O: Zig-built fixtures for arm64 and x86-64, universal files made from them, and hand-built headers for the edge cases.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../skills/binary-peek/scripts/binary-peek.ts";
import { detectFormat, parse } from "../../skills/binary-peek/scripts/lib/formats.ts";

let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "binary-peek-macho-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function fixture(name: string): Buffer {
  return Buffer.from(Bun.gunzipSync(readFileSync(join(import.meta.dir, "fixtures", `${name}.gz`))));
}

function file(name: string, bytes: Buffer): string {
  const path = join(root, name);
  writeFileSync(path, bytes);
  return path;
}

/** A universal file holding `slices` at 16 KB alignment, with 32- or 64-bit fat entries. */
function universal(slices: Array<{ cpu: number; bytes: Buffer }>, wide = false): Buffer {
  const align = 0x4000;
  const parts: Buffer[] = [];
  const header = Buffer.alloc(align);
  header.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0);
  header.writeUInt32BE(slices.length, 4);
  let offset = align;
  slices.forEach((slice, index) => {
    const at = 8 + index * (wide ? 32 : 20);
    header.writeUInt32BE(slice.cpu, at);
    if (wide) {
      header.writeBigUInt64BE(BigInt(offset), at + 8);
      header.writeBigUInt64BE(BigInt(slice.bytes.length), at + 16);
      header.writeUInt32BE(14, at + 24);
    } else {
      header.writeUInt32BE(offset, at + 8);
      header.writeUInt32BE(slice.bytes.length, at + 12);
      header.writeUInt32BE(14, at + 16);
    }
    const padded = Buffer.alloc(Math.ceil(slice.bytes.length / align) * align);
    slice.bytes.copy(padded);
    parts.push(padded);
    offset += padded.length;
  });
  return Buffer.concat([header, ...parts]);
}

/** Writes a thin Mach-O header and load commands into a 0x800-byte file; callers place linkedit data from 0x400. */
function thin(options: { wide: boolean; little: boolean; cpu: number; fileType: number; commands: Buffer[] }): Buffer {
  const bytes = Buffer.alloc(0x800);
  const word = (value: number, at: number) => (options.little ? bytes.writeUInt32LE(value, at) : bytes.writeUInt32BE(value, at));
  word(options.wide ? 0xfeedfacf : 0xfeedface, 0);
  word(options.cpu, 4);
  word(options.fileType, 12);
  word(options.commands.length, 16);
  word(options.commands.reduce((sum, command) => sum + command.length, 0), 20);
  word(0x80, 24);
  Buffer.concat(options.commands).copy(bytes, options.wide ? 32 : 28);
  return bytes;
}

/** A load command from 32-bit words and NUL-padded names, padded to 8 bytes. */
function command(little: boolean, cmd: number, fields: Array<number | string | [string, number]>): Buffer {
  const parts = fields.map((field) => {
    if (typeof field === "number") {
      const part = Buffer.alloc(4);
      if (little) part.writeUInt32LE(field);
      else part.writeUInt32BE(field);
      return part;
    }
    const [text, size] = typeof field === "string" ? [field, Math.ceil((field.length + 1) / 8) * 8] : field;
    const part = Buffer.alloc(size);
    part.write(text, "latin1");
    return part;
  });
  const body = Buffer.concat(parts);
  const result = Buffer.alloc(8 + Math.ceil(body.length / 8) * 8);
  if (little) {
    result.writeUInt32LE(cmd, 0);
    result.writeUInt32LE(result.length, 4);
  } else {
    result.writeUInt32BE(cmd, 0);
    result.writeUInt32BE(result.length, 4);
  }
  body.copy(result, 8);
  return result;
}

describe("Mach-O files built by Zig", () => {
  test("an arm64 executable names its CPU, entry, platform, libraries and signature, and binds each import to its library", async () => {
    const path = file("main-arm64", fixture("main-arm64"));
    const head = "mach-o64 le executable arm64 entry=0x100001608 macos=15.0 needs=2 signed";
    const summary = await main([path]);
    expect(summary.split("\n")[0]).toBe(head);
    expect(summary).toContain("\n__TEXT,__text addr=0x100001608 @0x1608 bytes=104\n");
    expect(summary).toContain("\n__TEXT,__stubs stubs addr=0x100001670 @0x1670 bytes=36\n");
    expect(await main([path, "--segments", "-m", "^__(TEXT|PAGEZERO) "])).toBe(`${head}\n__PAGEZERO --- @0x0 bytes=0 vaddr=0x0 mem=4294967296\n__TEXT r-x @0x0 bytes=5984 vaddr=0x100000000`);
    expect(await main([path, "--imports"])).toBe([
      head,
      "needs /usr/lib/libSystem.B.dylib",
      "needs @rpath/libpeek.dylib",
      "libSystem.B.dylib!dyld_stub_binder",
      "libSystem.B.dylib!_printf",
      "libSystem.B.dylib!_puts",
      "libpeek.dylib!_peek_add",
    ].join("\n"));
    expect(await main([path, "--exports", "-m", "_main"])).toBe(`${head}\n_main func global __TEXT,__text 0x100001608`);
    expect(await main([path, "--symbols", "-m", "^_peek_add "])).toBe(`${head}\n_peek_add notype global undefined 0x0 from=libpeek.dylib`);
  });

  test("an x86-64 dylib exports its global functions and data from the export trie, not its static function", async () => {
    const path = file("libpeek.dylib", fixture("libpeek-x86_64.dylib"));
    const exports = await main([path, "--exports"]);
    expect(exports.split("\n")[0]).toBe("mach-o64 le dylib x86-64 macos=15.0 id=@rpath/libpeek.dylib needs=1");
    for (const name of ["_peek_add", "_peek_name", "_peek_print", "_peek_twice"]) expect(exports).toMatch(new RegExp(`\\n${name} func global __TEXT,__text 0x[0-9a-f]+\\n`));
    expect(exports).toContain("\n_peek_counter data global __DATA,__data 0x3018");
    expect(exports).not.toContain("hidden");
    expect(await main([path, "--imports", "-m", "!"])).toBe("mach-o64 le dylib x86-64 macos=15.0 id=@rpath/libpeek.dylib needs=1\nlibSystem.B.dylib!dyld_stub_binder\nlibSystem.B.dylib!_puts\nlibSystem.B.dylib!_strdup");
  });

  test("an object file lists sections and symbols; imports are its undefined symbols and exports its external ones", async () => {
    const path = file("lib.o", fixture("lib-arm64.o"));
    const head = "mach-o64 le object arm64 macos=15.0";
    expect(await main([path])).toContain(`${head}\n__TEXT,__text addr=0x0 @0x238 bytes=32\n__DATA,__data addr=0x20 @0x258 bytes=4`);
    expect(await main([path, "--imports"])).toBe(`${head}\n_puts\n_strdup`);
    expect(await main([path, "--symbols", "-m", "^_peek_twice |^_puts "])).toBe(`${head}\n_peek_twice func global __TEXT,__text 0x18\n_puts notype global undefined 0x0`);
    const exports = await main([path, "--exports"]);
    expect(exports.split("\n")).toHaveLength(6);
    expect(exports).not.toContain("ltmp");
  });
});

describe("universal files", () => {
  const x86 = () => fixture("main-x86_64");
  const arm = () => fixture("main-arm64");

  test("the default view lists slices; other views read arm64 unless --arch picks another", async () => {
    for (const wide of [false, true]) {
      const path = file(`fat-${wide}`, universal([{ cpu: 0x01000007, bytes: x86() }, { cpu: 0x0100000c, bytes: arm() }], wide));
      const head = "mach-o universal slices=2 arch=arm64; mach-o64 le executable arm64 entry=0x100001608 macos=15.0 needs=2 signed";
      expect(await main([path])).toBe(`${head}\nx86-64 executable @0x4000 bytes=16783\narm64 executable @0xc000 bytes=49920`);
      expect(await main([path, "--imports", "-m", "peek"])).toBe(`${head}\nneeds @rpath/libpeek.dylib\nlibpeek.dylib!_peek_add`);
      const x86Head = "mach-o universal slices=2 arch=x86-64; mach-o64 le executable x86-64 entry=0x1000015f8 macos=15.0 needs=2";
      expect(await main([path, "--arch", "x86_64", "--segments", "-m", "^__TEXT "])).toBe(`${x86Head}\n__TEXT r-x @0x4000 bytes=5848 vaddr=0x100000000`);
      expect(await main([path, "--arch", "x86-64"])).toContain(`${x86Head}\n__TEXT,__text addr=0x1000015f8 @0x55f8 bytes=`);
      await expect(main([path, "--arch", "ppc"])).rejects.toThrow("No ppc slice; this universal file holds x86-64, arm64");
    }
  });

  test("without arm64 the first x86-64 slice is read; a thin file rejects another --arch, and other formats reject --arch", async () => {
    const path = file("fat-x86", universal([{ cpu: 7, bytes: Buffer.alloc(64) }, { cpu: 0x01000007, bytes: x86() }]));
    expect((await main([path])).split("\n")[0]).toStartWith("mach-o universal slices=2 arch=x86-64; mach-o64 le executable x86-64");
    const thinPath = file("thin-arm64", arm());
    await expect(main([thinPath, "--arch", "x86-64"])).rejects.toThrow("No x86-64 slice; this is a thin arm64 file");
    expect((await main([thinPath, "--arch", "arm64"])).split("\n")[0]).toStartWith("mach-o64 le executable arm64");
    await expect(main([file("plain.wasm", Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])), "--arch", "arm64"])).rejects.toThrow("--arch applies only to Mach-O");
  });

  test("a Java class keeps its own name; a cut universal header or slice is incomplete", async () => {
    const java = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65]);
    expect(detectFormat(java)).toBeUndefined();
    expect(await main([file("A.class", java)])).toBe("java class bytes=8: not parsed; --strings and --hex still work");
    const whole = universal([{ cpu: 0x01000007, bytes: x86() }, { cpu: 0x0100000c, bytes: arm() }]);
    expect(parse(whole.subarray(0, 30), "macho").incomplete).toBe(true);
    const cut = parse(whole.subarray(0, 0xc000 + 0x200), "macho");
    expect(cut.incomplete).toBe(true);
    expect(cut.sections).toEqual(["x86-64 executable @0x4000 bytes=16783", "arm64 executable @0xc000 bytes=512"]);
  });
});

describe("hand-built Mach-O headers", () => {
  test("a big-endian 32-bit PowerPC executable reads its thread entry, two-level imports and symbols, with control characters made spaces", async () => {
    const big = false;
    const segment = command(big, 0x1, [
      ["__TEXT", 16], 0x1000, 0x1000, 0, 0x800, 7, 5, 1, 0,
      ["__text", 16], ["__TEXT", 16], 0x1400, 0x40, 0x400, 2, 0, 0, 0x80000400, 0, 0,
    ]);
    const dylib = command(big, 0xc, [24, 0, 0x10000, 0x10000, "/usr/lib/libSystem.B.dylib"]);
    const symtab = command(big, 0x2, [0x500, 3, 0x600, 0x40]);
    const thread = command(big, 0x5, [1, 40, 0x1400, ...Array.from({ length: 39 }, () => 0)]);
    const bytes = thin({ wide: false, little: false, cpu: 18, fileType: 2, commands: [segment, dylib, symtab, thread] });
    const symbol = (index: number, name: number, type: number, section: number, description: number, value: number) => {
      const at = 0x500 + index * 12;
      bytes.writeUInt32BE(name, at);
      bytes[at + 4] = type;
      bytes[at + 5] = section;
      bytes.writeUInt16BE(description, at + 6);
      bytes.writeUInt32BE(value, at + 8);
    };
    bytes.write("\0_start\0_printf\0bad\nname\0", 0x600, "latin1");
    symbol(0, 1, 0x0f, 1, 0, 0x1400);
    symbol(1, 8, 0x01, 0, 0x0100, 0);
    symbol(2, 16, 0x0e, 1, 0, 0x1410);
    const path = file("ppc", bytes);
    const head = "mach-o32 be executable ppc entry=0x1400 needs=1";
    expect(await main([path])).toBe(`${head}\n__TEXT,__text addr=0x1400 @0x400 bytes=64`);
    expect(await main([path, "--segments"])).toBe(`${head}\n__TEXT r-x @0x0 bytes=2048 vaddr=0x1000 mem=4096`);
    expect(await main([path, "--symbols"])).toBe([
      head,
      "_start func global __TEXT,__text 0x1400",
      "_printf notype global undefined 0x0 from=libSystem.B.dylib",
      "bad name func local __TEXT,__text 0x1410",
    ].join("\n"));
    expect(await main([path, "--imports"])).toBe(`${head}\nneeds /usr/lib/libSystem.B.dylib\nlibSystem.B.dylib!_printf`);
    expect(await main([path, "--exports"])).toBe(`${head}\n_start func global __TEXT,__text 0x1400`);
  });

  test("a looping export trie ends and is incomplete; chained-fixup imports name their library or lookup kind", async () => {
    const little = true;
    const segment = command(little, 0x19, [
      ["__TEXT", 16], 0, 0, 0x1000, 0, 0, 0, 0x800, 0, 7, 5, 1, 0,
      ["__text", 16], ["__TEXT", 16], 0x400, 0, 0x40, 0, 0x400, 2, 0, 0, 0x80000400, 0, 0, 0,
    ]);
    const id = command(little, 0xd, [24, 0, 0x10000, 0x10000, "@rpath/libloop.dylib"]);
    const dylib = command(little, 0xc, [24, 0, 0x10000, 0x10000, "/usr/lib/libSystem.B.dylib"]);
    const trie = Buffer.from([0, 1, 0x5f, 0x61, 0, 6, 3, 0, 0x80, 0x08, 1, 0x62, 0, 0]);
    const exportsTrie = command(little, 0x80000033, [0x600, trie.length]);
    const fixups = command(little, 0x80000034, [0x700, 0x30 + 17]);
    const bytes = thin({ wide: true, little, cpu: 0x0100000c, fileType: 6, commands: [segment, id, dylib, exportsTrie, fixups] });
    trie.copy(bytes, 0x600);
    // Fixups header: version, starts, imports and symbols offsets, two imports, format 1, uncompressed names.
    for (const [index, value] of [0, 0x20, 0x20, 0x30, 2, 1, 0].entries()) bytes.writeUInt32LE(value, 0x700 + index * 4);
    bytes.writeUInt32LE(1 | (1 << 9), 0x720);
    bytes.writeUInt32LE(0xfe | (1 << 8) | (9 << 9), 0x724);
    bytes.write("\0_malloc\0_lookup\0", 0x730, "latin1");
    const path = file("libloop.dylib", bytes);
    const head = "mach-o64 le dylib arm64 id=@rpath/libloop.dylib needs=1";
    expect(await main([path, "--exports"])).toBe(`${head}\n_a func global __TEXT,__text 0x400\n[incomplete]`);
    expect(await main([path, "--imports"])).toBe(`${head}\nneeds /usr/lib/libSystem.B.dylib\nlibSystem.B.dylib!_malloc\n<flat>!_lookup weak\n[incomplete]`);
  });

  test("a file cut inside its load commands keeps what was read; one cut inside its header names only the format", async () => {
    const whole = fixture("main-arm64");
    const cut = await main([file("cut-commands", whole.subarray(0, 0x400))]);
    expect(cut.split("\n")[0]).toBe("mach-o64 le executable arm64");
    expect(cut).toContain("__TEXT,__text addr=0x100001608 @0x1608 bytes=104");
    expect(cut.endsWith("\n[incomplete]")).toBe(true);
    expect(await main([file("cut-header", whole.subarray(0, 20))])).toBe("macho bytes=20\n[no sections]\n[incomplete]");
    const linkedit = parse(whole.subarray(0, 0xc100), "macho");
    expect(linkedit.incomplete).toBe(true);
    expect(linkedit.head).toBe("mach-o64 le executable arm64 entry=0x100001608 macos=15.0 needs=2 signed");
  });

  test("--as macho reads a file whose magic was not detected only when it is Mach-O", async () => {
    await expect(main([file("not-macho", Buffer.alloc(64)), "--as", "macho"])).rejects.toThrow("Not a Mach-O file");
  });
});
