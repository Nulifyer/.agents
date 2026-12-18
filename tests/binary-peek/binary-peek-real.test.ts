import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Builds real binaries with the host toolchains, then reads them through the CLI. Each case skips when its producer is missing.
const script = resolve(import.meta.dir, "../../skills/binary-peek/scripts/binary-peek.ts");
let root = "";

function run(commandLine: string[]): string {
  const result = Bun.spawnSync(commandLine, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${commandLine.join(" ")} failed:\n${result.stderr.toString() || result.stdout.toString()}`);
  return result.stdout.toString();
}

const peek = (...args: string[]) => run([process.execPath, script, ...args]);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "binary-peek-real-"));
  writeFileSync(join(root, "native.c"), '#include <math.h>\nint peek_add(int a, int b) { return a + b; }\ndouble peek_cos(double x) { return cos(x); }\nint main(void) { return peek_add(1, 2); }\nconst char *peek_banner = "binary-peek-banner";\n');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("binary-peek on compiler output", () => {
  test.skipIf(!Bun.which("gcc") || !Bun.which("ar"))("reads GCC ELF executables, shared objects and ar archives", () => {
    const source = join(root, "native.c");
    const executable = join(root, "native-elf");
    const shared = join(root, "libnative.so");
    const object = join(root, "native.o");
    const archive = join(root, "libnative.a");
    const gcc = Bun.which("gcc") as string;
    run([gcc, source, "-o", executable, "-lm"]);
    run([gcc, "-shared", "-fPIC", source, "-o", shared, "-lm"]);
    run([gcc, "-c", source, "-o", object]);
    run([Bun.which("ar") as string, "rcs", archive, object]);

    const summary = peek(executable);
    expect(summary).toMatch(/^elf64 le pie x86-64 entry=0x[0-9a-f]+ needs=\d+\n/);
    expect(peek(executable, "--imports", "-m", "^needs")).toContain("needs libc.so.6");
    expect(summary).toContain(".text progbits");
    expect(summary).not.toContain("type=");
    expect(peek(executable, "--segments")).toMatch(/interp r-- .* \/lib.*ld-linux/);
    expect(peek(executable, "--symbols", "-m", "^peek_add ")).toMatch(/peek_add func global \.text 0x[0-9a-f]+ size=\d+/);
    expect(peek(executable, "--strings", "-m", "banner")).toMatch(/0x[0-9a-f]+ binary-peek-banner/);

    expect(peek(shared, "--exports", "-m", "^peek_")).toContain("peek_cos func global .text");
    expect(peek(shared, "--imports")).toContain("cos func global");

    const members = peek(archive);
    expect(members).toContain("<symbols>");
    expect(members).toContain("native.o");
    expect(peek(archive, "--symbols")).toContain("peek_add");
  });

  test.skipIf(!Bun.which("zig"))("reads Zig COFF objects, PE DLLs and WebAssembly modules", () => {
    const source = join(root, "cross.c");
    writeFileSync(source, "__declspec(dllexport) int peek_add(int a, int b) { return a + b; }\n");
    const wasmSource = join(root, "wasm.c");
    writeFileSync(wasmSource, "int peek_add(int a, int b) { return a + b; }\n");
    const coff = join(root, "cross-object");
    const dll = join(root, "cross.dll");
    const wasm = join(root, "cross.wasm");
    const zig = Bun.which("zig") as string;
    run([zig, "cc", "-target", "x86_64-windows-gnu", "-c", source, "-o", coff]);
    run([zig, "cc", "-target", "x86_64-windows-gnu", "-shared", source, "-o", dll]);
    run([zig, "cc", "-target", "wasm32-freestanding", "-fno-sanitize=undefined", "-nostdlib", "-Wl,--no-entry", "-Wl,--export=peek_add", wasmSource, "-o", wasm]);

    const object = peek(coff);
    expect(object).toStartWith("coff object x86-64");
    expect(peek(coff, "--symbols", "-m", "peek_add")).toContain("peek_add func global .text");

    expect(peek(dll).split("\n")[0]).toMatch(/^pe pe32\+ x86-64 dll/);
    expect(peek(dll, "--exports")).toContain("peek_add");
    expect(peek(dll, "--imports")).toMatch(/\.dll!\w/i);

    expect(peek(wasm)).toContain("custom producers");
    expect(peek(wasm, "--exports")).toContain("peek_add func");
  }, 120_000);
});
