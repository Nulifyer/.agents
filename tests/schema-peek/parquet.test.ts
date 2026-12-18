// Parquet footers from pinned files written by real Parquet writers, and hand-built broken ones.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { open, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../skills/schema-peek/scripts/schema-peek.ts";

type Fixture = { path: string; decodedName: string; sha256: string };

const fixtureRoot = join(import.meta.dir, "fixtures");
const script = join(import.meta.dir, "../../skills/schema-peek/scripts/schema-peek.ts");
const files = new Map<string, Buffer>();
let directory = "";

function path(name: string): string {
  return join(directory, name);
}

async function peek(...args: string[]): Promise<string> {
  return main([...args, "-o", "2000"]);
}

/** A copy of a fixture with `change` applied to its bytes. */
async function variant(name: string, from: string, change: (bytes: Buffer) => Buffer): Promise<string> {
  const target = path(name);
  await writeFile(target, change(Buffer.from(files.get(from) as Buffer)));
  return target;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "schema-peek-parquet-"));
  const manifest = JSON.parse(await readFile(join(fixtureRoot, "manifest.json"), "utf8")) as { fixtures: Fixture[] };
  for (const fixture of manifest.fixtures.filter((item) => item.decodedName.includes(".parquet"))) {
    const bytes = Buffer.from((await readFile(join(fixtureRoot, fixture.path), "ascii")).replace(/\s/g, ""), "base64");
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(fixture.sha256);
    files.set(fixture.decodedName, bytes);
    await writeFile(path(fixture.decodedName), bytes);
  }
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("pinned files from real writers", () => {
  test("a flat schema written by Impala", async () => {
    expect(await peek(path("alltypes_plain.parquet"))).toBe(`parquet metadata
file row-groups=1 created-by=impala version 1.3.0-INTERNAL (build 8a48ddb1eff…
id?: int32
bool_col?: boolean
tinyint_col?: int32
smallint_col?: int32
int_col?: int32
bigint_col?: int64
float_col?: float
double_col?: double
date_string_col?: byte_array
string_col?: byte_array
timestamp_col?: int96`);
  });

  test("lists nested three deep and maps in a map, written by parquet-mr", async () => {
    expect(await peek(path("nested_lists.snappy.parquet"))).toBe(`parquet metadata
file row-groups=1 created-by=parquet-mr version 1.8.2 (build c6522788629e590a…
a?: list
 list: group[]
  element?: list
   list: group[]
    element?: list
     list: group[]
      element?: byte_array string
b: int32
metadata
 org.apache.spark.sql.parquet.row.metadata`);
    expect(await peek(path("nested_maps.snappy.parquet"))).toBe(`parquet metadata
file row-groups=1 created-by=parquet-mr version 1.8.2 (build c6522788629e590a…
a?: map
 key_value: group[]
  key: byte_array string
  value?: map
   key_value: group[]
    key: int32
    value: boolean
b: int32
c: double
metadata
 org.apache.spark.sql.parquet.row.metadata`);
  });

  test("key-value metadata prints keys only, never the values", async () => {
    const output = await peek(path("list_columns.parquet"));
    expect(output).toBe(`parquet metadata
file row-groups=1 created-by=parquet-cpp version 1.5.1-SNAPSHOT
int64_list?: list
 list: group[]
  item?: int64
utf8_list?: list
 list: group[]
  item?: byte_array string
metadata
 pandas
 ARROW:schema`);
    // The pandas value is JSON that names its columns; none of it may print.
    const raw = (files.get("list_columns.parquet") as Buffer).toString("latin1");
    expect(raw).toContain("index_columns");
    expect(output).not.toMatch(/index_columns|pandas_version|\{/);
  });

  test("logical types and repetition from a plaintext footer whose columns are encrypted", async () => {
    expect(await peek(path("encrypt_columns_plaintext_footer.parquet.encrypted"))).toBe(`parquet metadata
file row-groups=1 encrypted-columns created-by=parquet-cpp-arrow version 19.0.0-SNAPSHOT
boolean_field: boolean
int32_field: int32 time(millis,utc)
int64_field: int64[]
int96_field: int96
float_field: float
double_field: double
ba_field?: byte_array
flba_field: fixed_len_byte_array(10)`);
  });

  test("an encrypted footer gets one line saying so", async () => {
    await expect(peek(path("encrypt_columns_and_footer.parquet.encrypted"))).rejects.toThrow(
      /^encrypt_columns_and_footer\.parquet\.encrypted has an encrypted footer \(PARE\): its schema cannot be read without the footer key$/,
    );
  });

  test("-s selects a path, hashed names keep type words, and stdin works", async () => {
    expect(await peek(path("nested_maps.snappy.parquet"), "-s", "a.key_value.value")).toBe(
      "parquet metadata path=a.key_value.value\nvalue?: map\n key_value: group[]\n  key: int32\n  value: boolean",
    );
    await expect(peek(path("nested_maps.snappy.parquet"), "-s", "a.nope")).rejects.toThrow("-s: no name under a matches; names there: key_value");
    const hashed = await peek(path("nested_maps.snappy.parquet"), "--names", "hash");
    expect(hashed).toContain(": group[]\n");
    expect(hashed).toContain(": byte_array string\n");
    expect(hashed).not.toMatch(/key_value|spark/);
    const child = Bun.spawnSync([process.execPath, script, "-", "rows.parquet"], { stdin: files.get("nested_lists.snappy.parquet") });
    expect(child.stdout.toString()).toBe(`${await peek(path("nested_lists.snappy.parquet"))}\n`);
  });

  test("routes by PAR1 magic whatever the name, and needs metadata access", async () => {
    const renamed = await variant("export.bin", "alltypes_plain.parquet", (bytes) => bytes);
    expect((await peek(renamed)).split("\n")[0]).toBe("parquet metadata");
    await expect(peek(path("alltypes_plain.parquet"), "--access", "declared")).rejects.toThrow("parquet needs --access metadata");
  });
});

describe("the footer alone is read", () => {
  test("a 3 GB sparse file costs two small reads", async () => {
    const bytes = files.get("alltypes_plain.parquet") as Buffer;
    const footerLength = bytes.readUInt32LE(bytes.length - 8);
    const tail = bytes.subarray(bytes.length - 8 - footerLength);
    const size = 3 * 1024 ** 3;
    const file = await open(path("huge.parquet"), "w");
    await file.write(Buffer.from("PAR1"), 0, 4, 0);
    await file.write(tail, 0, tail.length, size - tail.length);
    await file.close();
    const started = performance.now();
    expect(await peek(path("huge.parquet"))).toBe(await peek(path("alltypes_plain.parquet")));
    expect(performance.now() - started).toBeLessThan(1_000);
    await rm(path("huge.parquet"));
  });
});

describe("broken footers say what failed and what to try", () => {
  test("a file cut short, a footer length past the start, too few bytes, and a damaged footer", async () => {
    const cut = await variant("cut.parquet", "alltypes_plain.parquet", (bytes) => bytes.subarray(0, bytes.length - 100));
    await expect(peek(cut)).rejects.toThrow("cut.parquet does not end with PAR1, so its footer is missing: the file is truncated, still being written, or not Parquet. Re-copy it or let the writer finish");

    const long = await variant("long.parquet", "alltypes_plain.parquet", (bytes) => {
      bytes.writeUInt32LE(bytes.length, bytes.length - 8);
      return bytes;
    });
    await expect(peek(long)).rejects.toThrow(/^long\.parquet gives a footer length of 1851 bytes, which does not fit its 1851 bytes: the file is truncated or corrupt/);

    const tiny = await variant("tiny.parquet", "alltypes_plain.parquet", () => Buffer.from("PAR1PAR1"));
    await expect(peek(tiny)).rejects.toThrow("tiny.parquet is 8 bytes, too short for Parquet");

    // A footer whose bytes were overwritten: a list header claims more elements than there are bytes.
    const damaged = await variant("damaged.parquet", "alltypes_plain.parquet", (bytes) => {
      const length = bytes.readUInt32LE(bytes.length - 8);
      bytes.fill(0xff, bytes.length - 8 - length + 4, bytes.length - 8);
      return bytes;
    });
    await expect(peek(damaged)).rejects.toThrow(/^damaged\.parquet: the Parquet footer .+ at byte \d+ of \d+; the file is corrupt or was cut short\. Check that another Parquet reader opens it$/);

    // A hand-built footer: FileMetaData with version only, no schema.
    const empty = path("empty-schema.parquet");
    const footer = Buffer.from([0x15, 0x02, 0x00]);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(footer.length);
    await writeFile(empty, Buffer.concat([Buffer.from("PAR1"), footer, length, Buffer.from("PAR1")]));
    await expect(peek(empty)).rejects.toThrow("empty-schema.parquet: the Parquet footer has no schema; the file is corrupt");
  });
});
