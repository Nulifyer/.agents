import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../skills/binary-peek/scripts/binary-peek.ts";
import { detectFormat, parse } from "../../skills/binary-peek/scripts/lib/formats.ts";
import { estimateTokens } from "../../lib/tokens.ts";

let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "binary-peek-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function file(name: string, bytes: Buffer): string {
  const path = join(root, name);
  writeFileSync(path, bytes);
  return path;
}

/** One .text section: rva 0x2000 maps to file offset 0x200. */
function peFixture(): Buffer {
  const bytes = Buffer.alloc(0x800);
  const at = (rva: number) => rva - 0x2000 + 0x200;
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
  bytes.writeUInt32LE(0x2010, optional + 16);
  bytes.writeUInt16LE(3, optional + 68);
  const directories = optional + 112;
  bytes.writeUInt32LE(0x2200, directories);
  bytes.writeUInt32LE(40, directories + 4);
  bytes.writeUInt32LE(0x2300, directories + 8);
  bytes.writeUInt32LE(40, directories + 12);
  bytes.writeUInt32LE(0x2000, directories + 14 * 8);
  bytes.writeUInt32LE(72, directories + 14 * 8 + 4);
  const section = optional + 0xf0;
  bytes.write(".text", section);
  bytes.writeUInt32LE(0x600, section + 8);
  bytes.writeUInt32LE(0x2000, section + 12);
  bytes.writeUInt32LE(0x600, section + 16);
  bytes.writeUInt32LE(0x200, section + 20);
  bytes.writeUInt32LE(0x2100, at(0x2000) + 8);
  bytes.writeUInt32LE(1, at(0x2000) + 16);
  const metadata = at(0x2100);
  bytes.writeUInt32LE(0x424a5342, metadata);
  bytes.writeUInt32LE(12, metadata + 12);
  bytes.write("v4.0.30319\0\0", metadata + 16, "latin1");
  const exports = at(0x2200);
  bytes.writeUInt32LE(1, exports + 16);
  bytes.writeUInt32LE(1, exports + 24);
  bytes.writeUInt32LE(0x2260, exports + 32);
  bytes.writeUInt32LE(0x2268, exports + 36);
  bytes.writeUInt32LE(0x2270, at(0x2260));
  bytes.write("Add\0", at(0x2270), "latin1");
  const imports = at(0x2300);
  bytes.writeUInt32LE(0x2380, imports);
  bytes.writeUInt32LE(0x2350, imports + 12);
  bytes.write("KERNEL32.dll\0", at(0x2350), "latin1");
  bytes.writeUInt32LE(0x23a0, at(0x2380));
  bytes.write("ExitProcess\0", at(0x23a0) + 2, "latin1");
  return bytes;
}

/** A shared object with .dynsym, .dynstr and .dynamic: one needed library, one import, one export. */
function elfFixture(): Buffer {
  const bytes = Buffer.alloc(0x200 + 5 * 64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(bytes);
  bytes.writeUInt16LE(3, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeBigUInt64LE(0x200n, 40);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt16LE(5, 60);
  bytes.writeUInt16LE(1, 62);
  bytes.write("\0.shstrtab\0.dynsym\0.dynstr\0.dynamic\0", 0x100, "latin1");
  bytes.write("\0libm.so.6\0cos\0exported_fn\0", 0x140, "latin1");
  const symbol = (index: number, name: number, shndx: number, value: number, size: number) => {
    const base = 0x160 + index * 24;
    bytes.writeUInt32LE(name, base);
    bytes[base + 4] = 0x12;
    bytes.writeUInt16LE(shndx, base + 6);
    bytes.writeBigUInt64LE(BigInt(value), base + 8);
    bytes.writeBigUInt64LE(BigInt(size), base + 16);
  };
  symbol(1, 11, 0, 0, 0);
  symbol(2, 15, 4, 0x1000, 16);
  bytes.writeBigUInt64LE(1n, 0x1b0);
  bytes.writeBigUInt64LE(1n, 0x1b8);
  const header = (index: number, name: number, type: number, offset: number, size: number, link = 0, entrySize = 0) => {
    const base = 0x200 + index * 64;
    bytes.writeUInt32LE(name, base);
    bytes.writeUInt32LE(type, base + 4);
    bytes.writeBigUInt64LE(BigInt(offset), base + 24);
    bytes.writeBigUInt64LE(BigInt(size), base + 32);
    bytes.writeUInt32LE(link, base + 40);
    bytes.writeBigUInt64LE(BigInt(entrySize), base + 56);
  };
  header(1, 1, 3, 0x100, 40);
  header(2, 11, 11, 0x160, 72, 3, 24);
  header(3, 19, 3, 0x140, 32);
  header(4, 27, 6, 0x1b0, 32, 3, 16);
  return bytes;
}

const wasm = Buffer.from([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  2, 11, 1, 3, 0x65, 0x6e, 0x76, 3, 0x6c, 0x6f, 0x67, 0, 0,
  7, 7, 1, 3, 0x61, 0x64, 0x64, 0, 1,
  0, 5, 4, 0x6e, 0x61, 0x6d, 0x65,
]);

describe("binary-peek", () => {
  test("lists PE header, sections, imports with function names, and exports", async () => {
    const path = file("sample.dll", peFixture());
    const summary = await main([path]);
    expect(summary.split("\n")[0]).toBe("pe pe32+ x86-64 dll console entry=0x2010 clr=v4.0.30319");
    expect(summary).toContain(".text rva=0x2000 @0x200 bytes=1536");
    expect(await main([path, "--imports"])).toContain("KERNEL32.dll!ExitProcess");
    expect(await main([path, "--exports"])).toContain("Add #1");

    const nativeLinux = peFixture();
    nativeLinux.writeUInt16LE(0xfd1d, 0x84);
    expect(parse(nativeLinux, "pe").head).toContain("x86-64-linux");
  });

  test("names ELF types, machines, sections, needed libraries, imports and exports", async () => {
    const path = file("libsample.so", elfFixture());
    const summary = await main([path]);
    expect(summary.split("\n")[0]).toBe("elf64 le shared x86-64 needs=1");
    expect(summary).toContain(".dynsym dynsym @0x160 bytes=72");
    expect(summary).not.toContain("type=");
    const imports = await main([path, "--imports"]);
    expect(imports).toContain("needs libm.so.6");
    expect(imports).toContain("cos func global");
    expect(await main([path, "--exports"])).toContain("exported_fn func global .dynamic 0x1000 size=16");
    expect(await main([path, "--symbols", "-m", "^cos"])).toBe("elf64 le shared x86-64 needs=1\ncos func global undefined 0x0");
    expect(await main([path, "--segments"])).toContain("[no segments]");
  });

  test("lists COFF sections, archive members and symbols, and WebAssembly imports and exports", async () => {
    const coff = Buffer.alloc(96);
    coff.writeUInt16LE(0x8664, 0);
    coff.writeUInt16LE(1, 2);
    coff.writeUInt32LE(60, 8);
    coff.write("/4", 20);
    coff.writeUInt32LE(12, 36);
    coff.writeUInt32LE(20, 60);
    coff.write(".llvm_addrsig\0", 64);
    expect(detectFormat(coff)).toBe("coff");
    expect(await main([file("object", coff)])).toContain("coff object x86-64\n.llvm_addrsig @0x0 bytes=12");

    const symbols = Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from("shape_add\0")]);
    const header = (name: string, size: number) => {
      const bytes = Buffer.alloc(60, " ");
      bytes.write(name, 0);
      bytes.write(String(size), 48);
      bytes.write("`\n", 58);
      return bytes;
    };
    const archive = Buffer.concat([
      Buffer.from("!<arch>\n"), header("/", symbols.length), symbols,
      header("one.o/", 4), Buffer.from([1, 2, 3, 4]),
    ]);
    const archivePath = file("libone.a", archive);
    expect(await main([archivePath])).toContain("one.o @0x");
    expect(await main([archivePath, "--symbols"])).toContain("shape_add");

    const wasmPath = file("module.wasm", wasm);
    expect(await main([wasmPath])).toContain("custom name");
    expect(await main([wasmPath, "--imports"])).toContain("env.log func");
    expect(await main([wasmPath, "--exports"])).toContain("add func 1");
  });

  test("dumps strings and hex ranges for any file, and identifies unparsed formats", async () => {
    const blob = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("visible text here"), Buffer.from([0, 0xff]), Buffer.from("tiny")]);
    const path = file("blob.bin", blob);
    expect(await main([path, "--strings"])).toBe("0x3 visible text here");
    expect(await main([path, "--strings", "-n", "4"])).toBe("0x3 visible text here\n0x16 tiny");
    expect(await main([path, "--hex", "0x3:4"])).toBe("00000003  76 69 73 69                                      visi");
    expect(await main([file("archive.zip", Buffer.from("PK\x03\x04rest", "latin1"))])).toContain("zip bytes=8: not parsed");
    expect(await main([path])).toContain("unknown format");
    await expect(main([path, "--hex", "999"])).rejects.toThrow("past the end");
  });

  test("bounds long listings and refuses views that do not apply", async () => {
    const many = Buffer.from(Array.from({ length: 200 }, (_, index) => `string-number-${index}`).join("\0"));
    const output = await main([file("many.bin", many), "--strings", "-o", "80"]);
    expect(estimateTokens(output)).toBeLessThanOrEqual(80);
    expect(output.endsWith("[more]")).toBe(true);
    await expect(main([file("wasm2.wasm", wasm), "--segments"])).rejects.toThrow("--segments does not apply to wasm");
  });
});
