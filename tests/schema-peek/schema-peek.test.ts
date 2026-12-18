import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { peekApi } from "../../skills/schema-peek/scripts/adapters/api.ts";
import { peekData } from "../../skills/schema-peek/scripts/adapters/data.ts";
import { peekDatabase } from "../../skills/schema-peek/scripts/adapters/database.ts";
import { type PeekResult, type RenderOptions, renderPeek } from "../../skills/schema-peek/scripts/lib/core.ts";
import { routeTarget } from "../../skills/schema-peek/scripts/lib/route.ts";
import { estimateTokens } from "../../lib/tokens.ts";
import { main } from "../../skills/schema-peek/scripts/schema-peek.ts";
import { fakeToolPath, prepareFakeTools, writeFakeTool } from "./fake-tool.ts";

const CANARY = "SCHEMA_PEEK_PRIVATE_CANARY_7f92";
const options: RenderOptions = { maxOutput: 8_000, names: "show" };
let directory = "";

function rendered(result: PeekResult, overrides: Partial<RenderOptions> = {}): string {
  return renderPeek(result, { ...options, ...overrides });
}

async function write(name: string, content: string | Buffer): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, content);
  return path;
}


function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, source] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(source);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, end]);
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "schema-peek-"));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("routing", () => {
  test("routes its own formats and refuses others with a pointer to the owning skill", () => {
    const route = (name: string, header?: string) => routeTarget(name, name, header === undefined ? undefined : Buffer.from(header, "latin1"), undefined);
    expect(route("records.csv")).toEqual({ domain: "data", format: "csv" });
    expect(route("service/.env.production")).toEqual({ domain: "data", format: "env" });
    expect(route("contract.proto")).toEqual({ domain: "api" });
    expect(route("app.db")).toEqual({ domain: "database" });
    expect(route("extensionless", "SQLite format 3\0")).toEqual({ domain: "database" });
    expect(route("petstore.yaml", 'openapi: "3.0.0"\ninfo: {}\n')).toEqual({ domain: "api" });
    expect(route("schema.json", '{"$schema": "https://json-schema.org/draft/2020-12/schema"}')).toEqual({ domain: "api" });
    expect(route("records.json", '[{"id": 1}]')).toEqual({ domain: "data", format: "json" });
    expect(routeTarget("contract.json", "contract.json", undefined, "declared")).toEqual({ domain: "api" });
    expect(route("postgres://user@host/db")).toEqual({ domain: "database" });
    expect(route("mariadb://user@host/db")).toEqual({ domain: "database" });
    expect(route("sqlserver://user@host/db")).toEqual({ domain: "database" });
    expect(() => route("slides.pptx", "PK\x03\x04")).toThrow("to-markdown");
    expect(() => route("guide.md")).toThrow("rg -n");
    expect(() => route("page.html")).toThrow("page.html is HTML: use the to-markdown skill to read it as Markdown");
    expect(() => route("https://example.com/page.html")).toThrow("does not fetch URLs");
    expect(() => route("tool", "\x7fELF")).toThrow("binary-peek");
    expect(() => route("main.ts")).toThrow("code-symbol-search");
  });
});

describe("data", () => {
  test("types nested records from every value, not the first", async () => {
    const path = await write("records.json", JSON.stringify({
      data: [
        { id: 1, token: CANARY, zip: null, orders: [] },
        { id: 2, zip: "1", orders: [{ sku: CANARY, qty: 1 }], profile: { enabled: true } },
      ],
    }));
    const output = rendered(await peekData(path, undefined, undefined, true, options));
    expect(output).toBe("json observed\ndata: object[]\n id: integer\n token?: string\n zip: null|string\n orders: object[]\n  sku: string\n  qty: integer\n profile?: object\n  enabled: boolean");
    expect(output).not.toContain(CANARY);
  });

  test("maps YAML payloads, every JSONL record, and refuses other access modes before reading", async () => {
    const yaml = rendered(await peekData(await write("config.yaml", `server:\n  port: 8080\n  hosts: [${CANARY}]\n`), undefined, undefined, true, options));
    expect(yaml).toBe("yaml observed\nserver: object\n port: integer\n hosts: string[]");
    const lines = Array.from({ length: 300 }, (_, index) => JSON.stringify(
      index === 299 ? { event_id: index, actor: { email: CANARY, phone: CANARY } } : { event_id: index, actor: { email: CANARY } },
    ));
    const jsonl = rendered(await peekData(await write("events.ndjson", `${lines.join("\n")}\n`), undefined, undefined, true, options));
    expect(jsonl).toBe("jsonl observed\n$: object[]\n event_id: integer\n actor: object\n  email: string\n  phone?: string");
    expect(jsonl).not.toContain(CANARY);
    await expect(peekData(join(directory, "missing.json"), undefined, undefined, true, { ...options, access: "metadata" })).rejects.toThrow("json needs --access observed; --access metadata does not allow it");
  });

  test("reads every array item, CSV row and nesting level, so what appears late or deep is found", async () => {
    const items = Array.from({ length: 300 }, (_, index) => (index === 299 ? { id: "late", extra: true } : { id: index }));
    const array = rendered(await peekData(await write("items.json", JSON.stringify(items)), undefined, undefined, true, options));
    expect(array).toBe("json observed\n$: object[]\n id: integer|string\n extra?: boolean");

    const rows = Array.from({ length: 300 }, (_, index) => `${index},${index === 299 ? "late text" : index}`);
    const csv = rendered(await peekData(await write("late.csv", `id,value\n${rows.join("\n")}\n`), undefined, undefined, true, options));
    expect(csv).toBe("csv observed\nid: integer\nvalue: integer|string");

    let nested: unknown = { leaf: 1 };
    for (let level = 9; level >= 1; level--) nested = { [`l${level}`]: nested };
    const deep = rendered(await peekData(await write("deep.json", JSON.stringify(nested)), undefined, undefined, true, options));
    expect(deep).toEndWith("\n        l9: object\n         leaf: integer");
    expect(deep).not.toContain("depth-limited");
    const cut = rendered(await peekData(await write("deep.json", JSON.stringify(nested)), undefined, undefined, true, options), { maxOutput: 50 });
    expect(cut).toEndWith("[more]");

    const xml = `${Array.from({ length: 10 }, (_, level) => `<e${level}>`).join("")}${Array.from({ length: 10 }, (_, level) => `</e${9 - level}>`).join("")}`;
    const deepXml = rendered(await peekData(await write("deep.xml", xml), undefined, undefined, true, options));
    expect(deepXml).toEndWith("\n         e9 :1");
    expect(deepXml).not.toContain("[incomplete]");
  });

  test("a JSON Schema lists properties at every nesting level, and a self-referring alias stops with an error", async () => {
    let schema: Record<string, unknown> = { type: "string" };
    for (let level = 9; level >= 1; level--) schema = { type: "object", properties: { [`l${level}`]: schema } };
    const output = rendered(await peekApi(await write("deep.schema.json", JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", ...schema })), undefined, options));
    expect(output).toEndWith("\n         l9?: string");
    const loop = "$schema: https://json-schema.org/draft/2020-12/schema\ntype: object\nproperties: &p\n  child:\n    type: object\n    properties: *p\n";
    await expect(peekApi(await write("loop.schema.yaml", loop), undefined, options)).rejects.toThrow("a YAML alias refers to itself");
  });

  test("stops hostile nesting and self-referring YAML aliases with an error, not a stack overflow", async () => {
    const json = `${"[".repeat(5_000)}${"]".repeat(5_000)}`;
    await expect(peekData(await write("bomb.json", json), undefined, undefined, true, options)).rejects.toThrow("Nested more than 1,000 levels deep");
    const xml = `${"<a>".repeat(5_000)}${"</a>".repeat(5_000)}`;
    await expect(peekData(await write("bomb.xml", xml), undefined, undefined, true, options)).rejects.toThrow("Nested more than 1,000 levels deep");
    await expect(peekData(await write("loop.yaml", "a: &x\n  - *x\n"), undefined, undefined, true, options)).rejects.toThrow("a YAML alias refers to itself");
    const shared = rendered(await peekData(await write("shared.yaml", "a: &x [1, 2]\nb: [*x, *x, *x]\n"), undefined, undefined, true, options));
    expect(shared).toBe("yaml observed\na: integer[]\nb: integer[][]");
  });

  test("maps dotenv keys, XML elements and attributes, and delimited columns without values", async () => {
    const env = rendered(await peekData(await write(".env.patient-api", `# ${CANARY}\nexport PATIENT_API_URL=https://private.example/${CANARY}\nPATIENT_API_TOKEN="${CANARY}"\nPATIENT_API_TOKEN=x\n`), undefined, undefined, true, options));
    expect(env).toBe("env observed\nPATIENT_API_URL :2\nPATIENT_API_TOKEN redefined :3");

    const xml = rendered(await peekData(await write("response.xml", `<?xml version="1.0"?>\n<Response xmlns="urn:x" requestId="${CANARY}">\n  <Patient id="${CANARY}"><Name>${CANARY}</Name></Patient>\n  <Patient id="${CANARY}"/>\n</Response>\n`), undefined, undefined, true, options));
    expect(xml).toBe("xml observed\nResponse :2\n @requestId\n Patient repeated :3\n  @id\n  Name :3");

    const csv = rendered(await peekData(await write("rows.csv", `id,note,amount\n1,"line\nbreak, ${CANARY}",10.5\n2,,11\n`), undefined, undefined, true, options));
    expect(csv).toBe("csv observed\nid: integer\nnote: null|string\namount: integer|number");
    const headerless = rendered(await peekData(await write("bare.tsv", `2026-08-20\ttrue\n`), undefined, undefined, false, options));
    expect(headerless).toBe("tsv observed\ncolumn_1: date-time\ncolumn_2: boolean");
  });

  test("lists XLSX sheets and their tables from package metadata only", async () => {
    const path = await write("orders.xlsx", zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/><sheet name="Hidden" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="worksheet" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${CANARY}</t></is></c></row></sheetData></worksheet>`,
      "xl/worksheets/_rels/sheet1.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="table" Target="../tables/table1.xml"/></Relationships>`,
      "xl/tables/table1.xml": `<?xml version="1.0"?><table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="OrdersTable" displayName="OrdersTable" ref="A1:C3"><tableColumns count="2"><tableColumn id="1" name="order_id"/><tableColumn id="2" name="customer_email"/></tableColumns></table>`,
    }));
    const output = rendered(await peekData(path, undefined, undefined, true, options));
    expect(output).toBe("xlsx metadata\nsheet Orders\n table OrdersTable A1:C3\n  order_id\n  customer_email\nsheet Hidden hidden");
    expect(output).not.toContain(CANARY);
  });
});

describe("api", () => {
  test("maps OpenAPI operations, parameters, bodies and responses without examples or enum values", async () => {
    const path = await write("openapi.yaml", `openapi: 3.1.0
paths:
  /users/{id}:
    parameters:
      - { name: id, in: path, required: true, schema: { type: string } }
    get:
      operationId: getUser
      responses:
        "200":
          content:
            application/json:
              schema: { $ref: "#/components/schemas/User" }
        "404": { description: "${CANARY}" }
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema: { type: array, items: { $ref: "#/components/schemas/User" } }
      responses: { "204": { description: ok } }
components:
  schemas:
    User:
      type: object
      required: [id]
      properties:
        id: { type: string, example: "${CANARY}" }
        status: { type: string, enum: ["${CANARY}"] }
`);
    const output = rendered(await peekApi(path, undefined, options));
    expect(output).toBe("openapi-3.1.0 declared\n/users/{id}\n GET getUser\n  id: string path\n  200 application/json: User\n  404\n POST\n  id: string path\n  body application/json: User[]\n  204\nschemas\n User: object\n  id: string\n  status?: string");
    expect(output).not.toContain(CANARY);
  });

  test("maps JSON Schema, GraphQL SDL and Protocol Buffers", async () => {
    const schema = rendered(await peekApi(await write("invoice.schema.json", JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: "Invoice",
      type: "object",
      required: ["invoice_id"],
      properties: { invoice_id: { type: "string", examples: [CANARY] }, lines: { type: "array", items: { type: "object", properties: { amount: { type: "number", default: CANARY } } } } },
    })), undefined, options));
    expect(schema).toBe("json-schema declared\nschema object\n invoice_id: string\n lines?: object[]\n  amount?: number");

    const graphql = rendered(await peekApi(await write("commerce.graphql", `"""${CANARY}"""\nscalar DateTime\nenum Status {\n  PRIVATE_${CANARY}\n  PAID\n}\ntype Order {\n  id: ID!\n  placed(at: DateTime): DateTime\n}\n`), undefined, options));
    expect(graphql).toBe("graphql declared\nscalar DateTime :2\nenum Status members=2 :3\ntype Order :7\n id: ID! :8\n placed: DateTime :9");

    const proto = rendered(await peekApi(await write("orders.proto", `syntax = "proto3";\n// ${CANARY}\nmessage Order {\n  string id = 1;\n  repeated string tags = 2;\n  optional int64 total = 3;\n}\nenum Status { PRIVATE_${CANARY} = 0; PAID = 1; }\nservice Orders { rpc Get(Order) returns (Order); }\n`), undefined, options));
    expect(proto).toBe("protobuf declared\nmessage Order :3\n id: string :4\n tags: string repeated :5\n total?: int64 :6\nenum Status members=2 :8\nservice Orders :9\n rpc Get: Order -> Order :9");
  });
});

describe("database", () => {
  // Windows needs the fake tools compiled first, which takes longer than one test is given.
  beforeAll(() => prepareFakeTools(directory), 120_000);
  test("maps SQLite tables, views, keys, indexes and generated columns without rows or defaults", async () => {
    const path = join(directory, "commerce.sqlite");
    const database = new Database(path, { create: true });
    database.exec(`
      CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL DEFAULT '${CANARY}' UNIQUE);
      CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), subtotal REAL, total REAL GENERATED ALWAYS AS (subtotal * 2) STORED);
      CREATE INDEX orders_customer ON orders(customer_id);
      CREATE VIEW order_totals AS SELECT customer_id, total, '${CANARY}' AS private_value FROM orders;
      INSERT INTO customers(email) VALUES ('${CANARY}');
    `);
    database.close();
    const output = rendered(await peekDatabase({ file: path }, undefined, options));
    expect(output).toContain("sqlite metadata\ntable customers\n id: INTEGER pk=1\n email: TEXT not-null\n index sqlite_autoindex_customers_1 unique auto\n");
    expect(output).toContain(" customer_id: INTEGER not-null fk=customers.id\n subtotal: REAL\n total: REAL generated\n index orders_customer\n");
    expect(output).toContain("view order_totals");
    expect(output).not.toContain(CANARY);
    const focused = rendered(await peekDatabase({ file: path }, "orders", options));
    expect(focused).not.toContain("table customers");
    expect(await main([path, "-s", "orders"])).toBe(focused.replace(/\n\[more\]$/, ""));
    await expect(peekDatabase({ file: path }, "missing", options)).rejects.toThrow("No table or view named missing");
  });

  // Fake sqlgo and sqlcmd on PATH record what they receive, so secrets can be checked without a server.
  const SECRET = "Pw_SECRET_9q";
  const ROWS = [
    ["dbo", "orders", "BASE TABLE", "id", "int", "1", "1", ""],
    ["dbo", "orders", "BASE TABLE", "customer_id", "int", "0", "0", "customers.id"],
  ];
  const FAKE_SQLGO = `#!/usr/bin/env bun
const args = process.argv.slice(2);
const stdin = args.includes("--password-stdin") ? await Bun.stdin.text() : "";
await Bun.write(process.env.FAKE_LOG, JSON.stringify({ args, stdin }));
if (process.env.FAKE_FAIL) { console.error("login failed: " + args.join(" ") + " " + stdin); process.exit(2); }
if (args[0] === "conns") console.log("name: srv\\ndriver:   mssql\\npassword: ****");
else for (const row of ${JSON.stringify(ROWS)}) console.log(JSON.stringify(Object.fromEntries(["schema_name","table_name","kind","column_name","data_type","not_null","pk","fk"].map((k, i) => [k, row[i]]))));
`;
  const FAKE_SQLCMD = `#!/usr/bin/env bun
await Bun.write(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), password: process.env.SQLCMDPASSWORD }));
for (const row of ${JSON.stringify(ROWS)}) console.log(row.map((v) => v || "NULL").join("\\t"));
`;

  async function cli(tools: Record<string, string>, args: string[], env: Record<string, string> = {}) {
    const bin = await mkdtemp(join(directory, "bin-"));
    for (const [name, source] of Object.entries(tools)) await writeFakeTool(bin, name, source, directory);
    const log = join(bin, "log.json");
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../skills/schema-peek/scripts/schema-peek.ts"), ...args], {
      env: { PATH: fakeToolPath(bin), FAKE_LOG: log, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const logged = (await Bun.file(log).exists()) ? await Bun.file(log).text() : "";
    return { stdout, stderr, logged };
  }

  const MSSQL_URL = `sqlserver://sa:${SECRET}@db.internal:1433/shop`;

  test("reads SQL Server through sqlgo with the password on stdin, never in argv or output", async () => {
    const run = await cli({ sqlgo: FAKE_SQLGO }, ["--url-env", "DB_URL"], { DB_URL: MSSQL_URL });
    expect(run.stdout).toBe("sqlserver metadata\ntable orders\n id: int not-null pk=1\n customer_id: int fk=customers.id\n");
    const { args, stdin } = JSON.parse(run.logged) as { args: string[]; stdin: string };
    expect(args.join(" ")).not.toContain(SECRET);
    expect(args).toContain("--password-stdin");
    expect(stdin.trim()).toBe(SECRET);
  });

  test("falls back to sqlcmd with SQLCMDPASSWORD, then to an install hint naming both", async () => {
    const run = await cli({ sqlcmd: FAKE_SQLCMD }, ["--url-env", "DB_URL", "-s", "orders"], { DB_URL: MSSQL_URL });
    expect(run.stdout).toContain(" customer_id: int fk=customers.id\n");
    const { args, password } = JSON.parse(run.logged) as { args: string[]; password: string };
    expect(args.join(" ")).not.toContain(SECRET);
    expect(args).toEqual(expect.arrayContaining(["-S", "db.internal,1433", "-d", "shop", "-U", "sa"]));
    expect(password).toBe(SECRET);
    const none = await cli({}, ["--url-env", "DB_URL"], { DB_URL: MSSQL_URL });
    expect(none.stderr).toContain("sqlgo (github.com/Nulifyer/sqlgo) or sqlcmd (github.com/microsoft/go-sqlcmd)");
  });

  test("redacts the URL, user and password from tool errors", async () => {
    const run = await cli({ sqlgo: FAKE_SQLGO }, ["--url-env", "DB_URL"], { DB_URL: MSSQL_URL, FAKE_FAIL: "1" });
    expect(run.stderr).toContain("sqlgo exited 2");
    expect(run.stderr).toContain("--dsn <redacted>");
    expect(run.stderr).not.toContain(SECRET);
    expect(run.stderr).not.toContain("sa:");
  });

  test("refuses a URL with a password in the command without echoing any part of it", async () => {
    const message = "A URL with a password exposes it in the command line: put the URL in an environment variable and pass --url-env VAR, or use --conn NAME";
    for (const args of [[MSSQL_URL], [`postgres://app:${SECRET}@db.internal/shop`, "-s", "orders"], ["-s", "orders", `mysql://app:${SECRET}?x@db/shop`], [`postgres://app:${SECRET}@db/shop`, "--bogus"]]) {
      const run = await cli({}, args);
      expect(run.stderr.trim()).toBe(message);
      expect(run.stdout).toBe("");
      for (const piece of [SECRET, SECRET.slice(0, 6), SECRET.slice(-6), "db.internal"]) expect(run.stderr).not.toContain(piece);
    }
    const passwordless = await cli({}, ["postgres://app@127.0.0.1:1/shop"]);
    expect(passwordless.stderr).not.toContain("--url-env VAR, or use --conn NAME");
    expect(passwordless.stderr).toStartWith("Database:");
  });

  test("--conn needs sqlgo and reads the driver from the saved connection", async () => {
    const saved = await cli({ sqlgo: FAKE_SQLGO }, ["--conn", "srv"]);
    expect(saved.stdout).toStartWith("sqlserver metadata\n");
    expect(JSON.parse(saved.logged).args).toEqual(expect.arrayContaining(["-c", "srv"]));
    const missing = await cli({}, ["--conn", "srv"]);
    expect(missing.stderr).toContain("--conn needs sqlgo on PATH; pass the connection URL with --url-env VAR instead");
    const unset = await cli({}, ["--url-env", "NOT_SET"]);
    expect(unset.stderr).toContain("NOT_SET is empty or unset");
    const wrong = await cli({}, ["--url-env", "DB_URL"], { DB_URL: `https://u:${SECRET}@host/` });
    expect(wrong.stderr).not.toContain(SECRET);
  });
});

describe("rendering and CLI", () => {
  test("hashes or omits names, collapses identical siblings, and keeps a token budget", async () => {
    const result: PeekResult = {
      format: "json",
      access: "observed",
      nodes: [{ kind: "field", name: `private_${CANARY}`, dataType: `Patient_${CANARY}`, traits: [`fk=patient_${CANARY}.id`, "bytes=146944"], children: Array.from({ length: 40 }, (_, index) => ({ kind: "field", name: `field_${index}`, dataType: "string" })) }],
    };
    const hashed = rendered(result, { names: "hash" });
    expect(hashed.split("\n")[0]).toBe("json observed names=hash");
    expect(hashed).toMatch(/^#[0-9a-f]{10}: #[0-9a-f]{10} fk=#[0-9a-f]{10}\.#[0-9a-f]{10} bytes=146944$/m);
    expect(hashed).not.toContain(CANARY);
    const omitted = rendered(result, { names: "omit" });
    expect(omitted).toContain("\n field string ×40");
    expect(omitted).not.toContain(CANARY);
    const small = rendered(result, { maxOutput: 60 });
    expect(estimateTokens(small)).toBeLessThanOrEqual(60);
    expect(small.endsWith("[more]")).toBe(true);
  });

  test("routes through the CLI, reads stdin by virtual name, and never echoes parser input", async () => {
    expect(await main([await write("petstore.yaml", 'openapi: "3.0.0"\npaths: {}\n')])).toBe("openapi-3.0.0 declared");
    const json = await write("plain.json", JSON.stringify({ account_id: 1, secret: CANARY }));
    expect(await main([json])).toBe("json observed\naccount_id: integer\nsecret: string");
    await expect(main([await write("bad.json", `{"token": ${CANARY}}`)])).rejects.toThrow("Invalid JSON");
    await expect(main([await write("bad.json", `{"token": ${CANARY}}`)])).rejects.not.toThrow(CANARY);
    await expect(main([json, "-s", "users"])).rejects.toThrow("-s: no name at the top level matches; names there: account_id, secret");
    await expect(main([directory])).rejects.toThrow("code-symbol-search");

    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../skills/schema-peek/scripts/schema-peek.ts"), "-", "events.jsonl"], {
      stdin: new Blob([`${JSON.stringify({ id: 1, secret: CANARY })}\n`]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(stderr).toBe("");
    expect(stdout).toBe("jsonl observed\n$: object[]\n id: integer\n secret: string\n");
  });
});
