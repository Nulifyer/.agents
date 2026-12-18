import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

type Fixture = {
  path: string;
  decodedName: string;
  source: string;
  revision: string;
  sha256: string;
  license: string;
  purpose: string;
};

const workspace = resolve(import.meta.dir, "../..");
const fixtureRoot = join(import.meta.dir, "fixtures");
const script = join(workspace, "skills/schema-peek/scripts/schema-peek.ts");
const manifest = JSON.parse(readFileSync(join(fixtureRoot, "manifest.json"), "utf8")) as { schemaVersion: number; fixtures: Fixture[] };
const materialized = new Map<string, string>();
let temporaryRoot = "";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function command(commandLine: string[], cwd = workspace): { stdout: string; stderr: string; exitCode: number } {
  const result = Bun.spawnSync(commandLine, { cwd, stdout: "pipe", stderr: "pipe" });
  return { stdout: result.stdout.toString(), stderr: result.stderr.toString(), exitCode: result.exitCode };
}

function peek(target: string, ...args: string[]): string {
  const result = command([process.execPath, script, target, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout;
}

beforeAll(() => {
  temporaryRoot = mkdtempSync(join(tmpdir(), "schema-peek-real-"));
  for (const fixture of manifest.fixtures) {
    const stored = readFileSync(join(fixtureRoot, fixture.path));
    const bytes = fixture.path.endsWith(".b64") ? Buffer.from(stored.toString("ascii").replace(/\s/g, ""), "base64") : stored;
    const destination = join(temporaryRoot, fixture.decodedName);
    writeFileSync(destination, bytes);
    materialized.set(fixture.decodedName, destination);
  }

  const databasePath = join(temporaryRoot, "catalog.sqlite");
  const database = new Database(databasePath, { create: true });
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
    CREATE TABLE events (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id), payload BLOB);
    CREATE INDEX events_account_id ON events(account_id);
    CREATE VIEW account_events AS SELECT account_id, count(*) AS event_count FROM events GROUP BY account_id;
  `);
  database.close();

  const largeSchema = Array.from({ length: 7_000 }, (_, index) => `"""The type of record returned here; union Ghost${index} is prose."""\ntype Record${index} { id: ID! value: String }`).join("\n");
  writeFileSync(join(temporaryRoot, "large.graphql"), largeSchema);
});

afterAll(() => {
  rmSync(temporaryRoot, { recursive: true, force: true });
});

describe("schema-peek on pinned real files", () => {
  test("pins upstream bytes, provenance, licenses, and checksums", () => {
    expect(manifest.schemaVersion).toBe(1);
    expect(readFileSync(join(fixtureRoot, "LICENSE-APACHE-2.0.txt"), "utf8")).toContain("Apache License");
    expect(readFileSync(join(fixtureRoot, "NOTICE-POI.txt"), "utf8")).toContain("Apache POI");
    for (const fixture of manifest.fixtures) {
      const path = materialized.get(fixture.decodedName);
      expect(path).toBeDefined();
      expect(sha256(readFileSync(path as string))).toBe(fixture.sha256);
      expect(fixture.source).toContain(fixture.revision);
      expect(fixture.license).toBe("Apache-2.0");
      expect(fixture.purpose.length).toBeGreaterThan(20);
    }
  });

  test("routes declared GraphQL and Protobuf without metadata probing", () => {
    const graphql = peek(join(fixtureRoot, "generated/described-schema.graphql"), "--access", "declared", "--names", "show", "-o", "3000");
    expect(graphql.split("\n")[0]).toBe("graphql declared");
    expect(graphql).toContain("type Account");
    expect(graphql).toContain("scalar Timestamp");
    expect(graphql).not.toContain("type of");
    expect(graphql).not.toContain("type Phantom");

    const protobuf = peek(join(fixtureRoot, "generated/service.proto"), "--access", "declared", "--names", "show", "-o", "2000");
    expect(protobuf.split("\n")[0]).toBe("protobuf declared");
    expect(protobuf).toContain("service Directory");
    expect(protobuf).toContain("rpc Lookup: LookupRequest -> LookupReply");
  });

  test("parses description-heavy GraphQL in bounded time without prose declarations", () => {
    const started = performance.now();
    const output = peek(join(temporaryRoot, "large.graphql"), "--access", "declared", "--names", "show", "-o", "1200");
    const elapsed = performance.now() - started;
    expect(output).toContain("type Record0");
    expect(output).not.toContain("type of");
    expect(elapsed).toBeLessThan(4_000);
  });

  test("routes pinned OpenAPI YAML by its header and maps operations and schemas", () => {
    const output = peek(materialized.get("petstore.yaml") as string, "-o", "5000");
    expect(output.split("\n")[0]).toBe("openapi-3.0.0 declared");
    expect(output).toContain("/pets\n GET listPets\n  limit?: integer query\n  200 application/json: Pets\n");
    expect(output).toContain("schemas\n Pet: object\n  id: integer\n  name: string\n  tag?: string\n Pets: Pet[]");
  });

  test("maps a pinned XLSX workbook's sheets and table columns", () => {
    const workbook = peek(materialized.get("ExcelTables.xlsx") as string, "-o", "2000");
    expect(workbook).toBe("xlsx metadata\nsheet ExcelTable\n table TableName G1:I4\n  Name\n  Age\n  AgeGroup\n");
  });

  test("maps a database generated by SQLite without reading rows", () => {
    const output = peek(join(temporaryRoot, "catalog.sqlite"), "--access", "metadata", "--names", "show", "-o", "3000");
    expect(output).toContain("table accounts");
    expect(output).toContain("table events");
    expect(output).toContain("fk=accounts.id");
    expect(output).toContain("view account_events");
  });

  test("bounds ragged, trailing-empty CSV records to useful columns", () => {
    const output = peek(join(fixtureRoot, "generated/ragged.csv"), "--names", "show", "-o", "2000");
    expect(output).toContain("Network_Count: ");
    expect(output).toContain("column_5: ");
    expect(output).not.toContain("column_6");
  });
});
