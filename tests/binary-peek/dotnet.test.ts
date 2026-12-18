// .NET metadata in PE files: a fixture assembly built from fixtures/src/Fixture.cs, damaged copies of it, and the installed runtime when present.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../skills/binary-peek/scripts/binary-peek.ts";
import { parse } from "../../skills/binary-peek/scripts/lib/formats.ts";

const fixturePath = join(import.meta.dir, "fixtures", "Peek.Fixture.dll");
const fixture = () => readFileSync(fixturePath);
const HEAD = "pe pe32 x86 dll console entry=0x316e clr=v4.0.30319 assembly=Peek.Fixture version=1.0.0.0 tfm=.NETCoreApp,Version=v11.0 refs=3";

/** File offset of the `#~` tables stream, found through the metadata root. */
function tablesStream(bytes: Buffer): number {
  const root = bytes.indexOf("BSJB", 0, "latin1");
  let at = root + 16 + bytes.readUInt32LE(root + 12) + 4;
  for (let index = 0; index < bytes.readUInt16LE(at - 2); index++) {
    const end = bytes.indexOf(0, at + 8);
    if (bytes.toString("latin1", at + 8, end) === "#~") return root + bytes.readUInt32LE(at);
    at = at + 8 + Math.ceil((end - at - 8 + 1) / 4) * 4;
  }
  throw new Error("No #~ stream");
}

describe(".NET assemblies", () => {
  test("the head adds the assembly name, version, target framework and reference count", async () => {
    expect((await main([fixturePath])).split("\n")[0]).toBe(HEAD);
  });

  test("--exports lists public types and their public and protected members with decoded signatures, and forwarded types", async () => {
    const exports = (await main([fixturePath, "--exports", "-o", "4000"])).split("\n");
    for (const line of [
      "public class Peek.Fixture.Shape",
      "public const int Peek.Fixture.Shape::Sides",
      "public static readonly string Peek.Fixture.Shape::Kind",
      "protected double Peek.Fixture.Shape::area",
      "public Peek.Fixture.Shape::.ctor(double area)",
      "public int Peek.Fixture.Shape::Add(int a, int b)",
      "public double Peek.Fixture.Shape::Add(double a, double b, out bool overflow)",
      "public virtual void Peek.Fixture.Shape::Scale(ref double factor, in int times)",
      "protected internal static List<string> Peek.Fixture.Shape::Names(Dictionary<string, int[]> map)",
      "public int Peek.Fixture.Shape::Count { get; private set; }",
      "public event EventHandler Peek.Fixture.Shape::Changed",
      "public struct Peek.Fixture.Point",
      "public interface Peek.Fixture.IBox<T>",
      "public T Peek.Fixture.IBox<T>::Value { get; }",
      "public sealed class Peek.Fixture.Box<T>",
      "public KeyValuePair<string, T>? Peek.Fixture.Box<T>::Pair(int? index)",
      "public enum Peek.Fixture.Color",
      "public delegate Peek.Fixture.Mapper",
      "public static class Peek.Fixture.Api",
      "public class Peek.Fixture.Shape+Inner",
      "public T Peek.Fixture.Shape+Inner::Echo<T>(T value)",
      "exported System.Uri forwarded to System.Runtime",
    ]) expect(exports).toContain(line);
    for (const hidden of ["Secret", "hidden", "Hidden", "Native", "k__BackingField", "get_Name"]) expect(exports.join("\n")).not.toContain(hidden);
  });

  test("--symbols lists every type and member with its access", async () => {
    const symbols = (await main([fixturePath, "--symbols", "-o", "4000"])).split("\n");
    for (const line of [
      "internal int Peek.Fixture.Shape::Secret()",
      "private int Peek.Fixture.Shape::hidden",
      "private class Peek.Fixture.Shape+Hidden",
      "internal static class Peek.Fixture.Native",
      "internal static extern int Peek.Fixture.Native::GetPid()",
      "public static extern int Peek.Fixture.Native::GetTempPathW(int length, char* buffer)",
      "private string Peek.Fixture.Shape::<Name>k__BackingField",
    ]) expect(symbols).toContain(line);
  });

  test("--imports lists native imports, assemblies, P/Invoke targets, then referenced types and members by assembly", async () => {
    const imports = (await main([fixturePath, "--imports", "-o", "4000"])).split("\n");
    expect(imports.slice(0, 7)).toEqual([
      HEAD,
      "mscoree.dll!_CorDllMain",
      "needs System.Runtime 11.0.0.0",
      "needs System.Collections 11.0.0.0",
      "needs System.Threading 11.0.0.0",
      "libc!getpid",
      "kernel32.dll!GetTempPathW",
    ]);
    for (const line of [
      "System.Runtime!System.Object",
      "System.Collections!System.Collections.Generic.Dictionary`2",
      "System.Collections!System.Collections.Generic.Dictionary`2+KeyCollection",
      "System.Runtime!System.Object::.ctor()",
      "System.Runtime!System.Delegate::Combine(Delegate, Delegate) : Delegate",
      "System.Threading!System.Threading.Interlocked::CompareExchange``1(ref !!0, !!0, !!0) : !!0",
      "System.Collections!System.Collections.Generic.Dictionary<string, int[]>::get_Keys() : Dictionary<!0, !1>+KeyCollection",
      "System.Runtime!System.EventArgs::Empty : EventArgs",
    ]) expect(imports).toContain(line);
  });

  test("a damaged signature prints ? for that member and marks the output incomplete", async () => {
    const bytes = fixture();
    // Add(int, int): blob length 5, HASTHIS, two parameters, returns int, takes int and int.
    const at = bytes.indexOf(Buffer.from([0x05, 0x20, 0x02, 0x08, 0x08, 0x08]));
    expect(at).toBeGreaterThan(0);
    bytes[at + 5] = 0x17;
    const model = parse(bytes, "pe");
    expect(model.incomplete).toBe(true);
    expect(model.exports).toContain("public ? Peek.Fixture.Shape::Add(?)");
    expect(model.exports).toContain("public double Peek.Fixture.Shape::Add(double a, double b, out bool overflow)");
  });

  test("a table that claims more rows than the file holds is read up to the end of its stream and marked incomplete", () => {
    const bytes = fixture();
    // Row counts follow the 24-byte tables header; TypeDef is the third table present, after Module and TypeRef.
    bytes.writeUInt32LE(0x00ffffff, tablesStream(bytes) + 24 + 8);
    const model = parse(bytes, "pe");
    expect(model.incomplete).toBe(true);
    expect(model.head).toStartWith("pe pe32 x86 dll console entry=0x316e clr=v4.0.30319");
  });

  test("an assembly cut anywhere parses or fails with a plain error, never a crash", () => {
    const whole = fixture();
    for (let size = 0; size < whole.length; size += 37) {
      try {
        parse(whole.subarray(0, size), "pe");
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(TypeError);
        expect(error).not.toBeInstanceOf(RangeError);
      }
    }
    const tables = tablesStream(whole);
    const cut = parse(whole.subarray(0, tables + 200), "pe");
    expect(cut.incomplete).toBe(true);
  });
});

// The installed .NET runtime, when present, gives real ReadyToRun assemblies of every size.
const runtimeRoot = "/usr/share/dotnet/shared/Microsoft.NETCore.App";
const runtime = existsSync(runtimeRoot) ? readdirSync(runtimeRoot).map((version) => join(runtimeRoot, version)).find((folder) => existsSync(join(folder, "System.Text.Json.dll"))) : undefined;

describe(".NET runtime assemblies", () => {
  test.skipIf(!runtime)("System.Text.Json names its assembly, public API and references", async () => {
    const path = join(runtime as string, "System.Text.Json.dll");
    const head = (await main([path])).split("\n")[0] as string;
    expect(head).toMatch(/^pe pe32\+ x86-64\S* dll console entry=0x0 clr=v4\.0\.30319 r2r assembly=System\.Text\.Json version=\d+\.\d+\.\d+\.\d+ tfm=\.NETCoreApp,Version=v\d+\.\d+ refs=\d+$/);
    expect(await main([path, "--exports", "-m", "^public static class System.Text.Json.JsonSerializer$"])).toBe(`${head}\npublic static class System.Text.Json.JsonSerializer`);
    expect(await main([path, "--exports", "-m", "JsonSerializer::Serialize<TValue>\\(TValue value, JsonSerializerOptions options\\)$"])).toBe(`${head}\npublic static string System.Text.Json.JsonSerializer::Serialize<TValue>(TValue value, JsonSerializerOptions options)`);
    expect(await main([path, "--imports", "-m", "^needs System.Runtime "])).toMatch(/\nneeds System\.Runtime \d+\.\d+\.\d+\.\d+$/);
    expect(parse(readFileSync(path), "pe").incomplete).toBe(false);
  });

  test.skipIf(!runtime)("System.Private.CoreLib parses whole", () => {
    const model = parse(readFileSync(join(runtime as string, "System.Private.CoreLib.dll")), "pe");
    expect(model.incomplete).toBe(false);
    expect(model.exports).toContain("public sealed class System.String");
    expect(model.exports).toContain("public ref readonly T System.ReadOnlySpan<T>::GetPinnableReference()");
  });
});
