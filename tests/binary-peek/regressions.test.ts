// Regression tests for reviewed defects: truncated files, per-import lines, bounded heads, MSVC names, strings and hex.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../skills/binary-peek/scripts/binary-peek.ts";
import { parse } from "../../skills/binary-peek/scripts/lib/formats.ts";
import { estimateTokens } from "../../lib/tokens.ts";

let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "binary-peek-regressions-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function file(name: string, bytes: Buffer): string {
  const path = join(root, name);
  writeFileSync(path, bytes);
  return path;
}

/**
 * A PE32+ DLL with one .text section (rva 0x1000 at file offset 0x400) and an import table.
 * `descriptors` import descriptors all share one lookup table of `names.length` thunks.
 */
function peWithImports(names: string[], descriptors = 1): Buffer {
  const thunkTable = 0x1000 + descriptors * 20 + 20;
  const nameTable = thunkTable + (names.length + 1) * 8;
  const library = nameTable;
  let cursor = library + 16;
  const nameRvas = names.map((name) => {
    const rva = cursor;
    cursor += 2 + name.length + 1 + ((name.length + 1) % 2);
    return rva;
  });
  const sectionSize = Math.ceil((cursor - 0x1000) / 0x200) * 0x200;
  const bytes = Buffer.alloc(0x400 + sectionSize);
  const at = (rva: number) => rva - 0x1000 + 0x400;
  bytes.write("MZ");
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write("PE\0\0", 0x80, "latin1");
  const coff = 0x84;
  bytes.writeUInt16LE(0x8664, coff);
  bytes.writeUInt16LE(1, coff + 2);
  bytes.writeUInt16LE(0xf0, coff + 16);
  bytes.writeUInt16LE(0x2002, coff + 18);
  const optional = coff + 20;
  bytes.writeUInt16LE(0x20b, optional);
  bytes.writeUInt16LE(3, optional + 68);
  const directories = optional + 112;
  bytes.writeUInt32LE(0x1000, directories + 8);
  bytes.writeUInt32LE(descriptors * 20, directories + 12);
  const section = optional + 0xf0;
  bytes.write(".text", section);
  bytes.writeUInt32LE(sectionSize, section + 8);
  bytes.writeUInt32LE(0x1000, section + 12);
  bytes.writeUInt32LE(sectionSize, section + 16);
  bytes.writeUInt32LE(0x400, section + 20);
  for (let index = 0; index < descriptors; index++) {
    bytes.writeUInt32LE(thunkTable, at(0x1000 + index * 20));
    bytes.writeUInt32LE(library, at(0x1000 + index * 20 + 12));
  }
  bytes.write("KERNEL32.dll\0", at(library), "latin1");
  names.forEach((name, index) => {
    bytes.writeUInt32LE(nameRvas[index] as number, at(thunkTable + index * 8));
    bytes.write(`${name}\0`, at(nameRvas[index] as number) + 2, "latin1");
  });
  return bytes;
}

/** An ELF64 executable with one program header and a .dynamic section that needs each library in `needed`. */
function elfWithNeeded(needed: string[]): Buffer {
  const dynstr = Buffer.from(`\0${needed.join("\0")}\0`, "latin1");
  const shstrtab = Buffer.from("\0.shstrtab\0.dynstr\0.dynamic\0", "latin1");
  const dynstrAt = 0x100;
  const shstrAt = dynstrAt + dynstr.length;
  const dynamicAt = Math.ceil((shstrAt + shstrtab.length) / 8) * 8;
  const dynamicSize = (needed.length + 1) * 16;
  const headers = dynamicAt + dynamicSize;
  const bytes = Buffer.alloc(headers + 4 * 64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(bytes);
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeBigUInt64LE(0x401000n, 24);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeBigUInt64LE(BigInt(headers), 40);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(1, 56);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt16LE(4, 60);
  bytes.writeUInt16LE(2, 62);
  bytes.writeUInt32LE(1, 64);
  bytes.writeUInt32LE(5, 68);
  dynstr.copy(bytes, dynstrAt);
  shstrtab.copy(bytes, shstrAt);
  let offset = 1;
  needed.forEach((name, index) => {
    bytes.writeBigUInt64LE(1n, dynamicAt + index * 16);
    bytes.writeBigUInt64LE(BigInt(offset), dynamicAt + index * 16 + 8);
    offset += name.length + 1;
  });
  const header = (index: number, name: number, type: number, at: number, size: number, link = 0) => {
    const base = headers + index * 64;
    bytes.writeUInt32LE(name, base);
    bytes.writeUInt32LE(type, base + 4);
    bytes.writeBigUInt64LE(BigInt(at), base + 24);
    bytes.writeBigUInt64LE(BigInt(size), base + 32);
    bytes.writeUInt32LE(link, base + 40);
  };
  header(1, 11, 3, dynstrAt, dynstr.length);
  header(2, 1, 3, shstrAt, shstrtab.length);
  header(3, 19, 6, dynamicAt, dynamicSize, 1);
  return bytes;
}

function member(name: string, data: Buffer): Buffer {
  const header = Buffer.alloc(60, " ");
  header.write(name, 0);
  header.write(String(data.length), 48);
  header.write("`\n", 58);
  return Buffer.concat([header, data, data.length % 2 ? Buffer.from("\n") : Buffer.alloc(0)]);
}

const ARCH = Buffer.from("!<arch>\n");

describe("truncated files", () => {
  test("an ELF cut before its section headers prints what was read and [incomplete]", async () => {
    const whole = elfWithNeeded(["libm.so.6"]);
    const cut = file("cut.elf", whole.subarray(0, 0x100));
    expect(await main([cut])).toBe("elf64 le executable x86-64 entry=0x401000\n[no sections]\n[incomplete]");
    expect(await main([cut, "--segments"])).toBe("elf64 le executable x86-64 entry=0x401000\nload r-x @0x0 bytes=0 vaddr=0x0\n[incomplete]");
    expect(await main([file("header.elf", whole.subarray(0, 30))])).toBe("elf bytes=30\n[no sections]\n[incomplete]");
  });

  test("an archive cut inside a member header or with a short symbol table is incomplete, not an error", async () => {
    const one = member("a.o/", Buffer.from("0123456789"));
    expect(await main([file("cut-header.a", Buffer.concat([ARCH, one, member("b.o/", Buffer.from("xy")).subarray(0, 30)]))])).toBe("archive members=1\na.o @0x44 bytes=10\n[incomplete]");
    expect(await main([file("cut-data.a", Buffer.concat([ARCH, one, member("b.o/", Buffer.from("xyzw")).subarray(0, 62)]))])).toBe("archive members=2\na.o @0x44 bytes=10\nb.o @0x8a bytes=2\n[incomplete]");
    expect(await main([file("short-symbols.a", Buffer.concat([ARCH, member("/", Buffer.from([0, 1]))]))])).toBe("archive members=1\n<symbols> @0x44 bytes=2\n[incomplete]");
    expect(await main([file("padded.a", Buffer.concat([ARCH, one, Buffer.from("\n")]))])).toBe("archive members=1\na.o @0x44 bytes=10");
  });
});

describe("imports and heads", () => {
  test("PE imports print one library!function line each, so -o and -m work", async () => {
    const path = file("many.dll", peWithImports(Array.from({ length: 150 }, (_, index) => `Function${index}`)));
    const bounded = await main([path, "--imports", "-o", "100"]);
    expect(estimateTokens(bounded)).toBeLessThanOrEqual(100);
    expect(bounded).toContain("\nKERNEL32.dll!Function0\n");
    expect(bounded.endsWith("[more]")).toBe(true);
    expect(await main([path, "--imports", "-m", "!Function149$"])).toBe("pe pe32+ x86-64 dll console entry=0x0\nKERNEL32.dll!Function149");
  });

  test("a crafted import table stops at the thunk cap with [incomplete]", async () => {
    const started = performance.now();
    const model = parse(peWithImports(Array.from({ length: 32_768 }, () => "F"), 4096), "pe");
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(model.imports?.length).toBeGreaterThan(90_000);
    expect(model.imports?.length).toBeLessThanOrEqual(100_000);
    expect(model.incomplete).toBe(true);
  });

  test("the ELF head counts needed libraries and fits -o; --imports names them", async () => {
    const needed = Array.from({ length: 60 }, (_, index) => `libvery-long-library-name-number-${index}-ghc9.6.7.so`);
    const path = file("needs.elf", elfWithNeeded(needed));
    const segments = await main([path, "--segments", "-o", "50"]);
    expect(segments.split("\n")[0]).toBe("elf64 le executable x86-64 entry=0x401000 needs=60");
    expect(estimateTokens(segments)).toBeLessThanOrEqual(50);
    const imports = await main([path, "--imports", "-m", "number-59-", "-o", "80"]);
    expect(imports).toContain(`needs ${needed[59]}`);
  });
});

describe("archive names, strings and hex", () => {
  test("MSVC long member names end at NUL", async () => {
    const names = Buffer.from("first_long_member_name.obj\0second_long_member_name.obj\0", "latin1");
    const archive = Buffer.concat([ARCH, member("//", names), member("/0", Buffer.from("abcd")), member("/27", Buffer.from("abcdef"))]);
    const output = await main([file("msvc.lib", archive)]);
    expect(output).toBe("archive members=3\n<names> @0x44 bytes=55\nfirst_long_member_name.obj @0xb8 bytes=4\nsecond_long_member_name.obj @0xf8 bytes=6");
  });

  test("--strings skips blank runs and gives the offset of the first printed character", async () => {
    const path = file("blank.bin", Buffer.from("abc\0      \0\tleading tab text  \0", "latin1"));
    expect(await main([path, "--strings"])).toBe("0xc leading tab text");
  });

  test("the default --hex fits the default budget, and [more] names the next offset", async () => {
    const path = file("bytes.bin", Buffer.alloc(1024, 0x41));
    const dump = await main([path, "--hex", "0"]);
    expect(estimateTokens(dump)).toBeLessThanOrEqual(400);
    expect(dump).not.toContain("[more]");
    expect(dump.split("\n")).toHaveLength(4);
    const more = await main([path, "--hex", "0x10:512", "-o", "200"]);
    expect(estimateTokens(more)).toBeLessThanOrEqual(200);
    const lines = more.split("\n");
    const next = Number.parseInt(lines.at(-2)?.slice(0, 8) ?? "", 16) + 16;
    expect(lines.at(-1)).toBe(`[more] next: --hex 0x${next.toString(16)}`);
  });
});
