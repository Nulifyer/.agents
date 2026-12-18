// Regression tests for reviewed defects. The planted value must never print.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { peekApi } from "../../skills/schema-peek/scripts/adapters/api.ts";
import { peekData } from "../../skills/schema-peek/scripts/adapters/data.ts";
import { catalogQuery, peekDatabase, sqlcmdCommand } from "../../skills/schema-peek/scripts/adapters/database.ts";
import { type PeekResult, type RenderOptions, renderPeek } from "../../skills/schema-peek/scripts/lib/core.ts";
import { hasUrlPassword, main } from "../../skills/schema-peek/scripts/schema-peek.ts";
import { fakeToolPath, prepareFakeTools, writeFakeTool } from "./fake-tool.ts";

const SECRET = "SECRET_TOKEN_9f3a";
const options: RenderOptions = { maxOutput: 8_000, names: "show" };
const script = join(import.meta.dir, "../../skills/schema-peek/scripts/schema-peek.ts");
let directory = "";

async function write(name: string, content: string | Buffer): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, content);
  return path;
}

async function data(name: string, content: string | Buffer, header = true): Promise<string> {
  return renderPeek(await peekData(await write(name, content), undefined, undefined, header, options), options);
}

async function api(name: string, content: string): Promise<string> {
  return renderPeek(await peekApi(await write(name, content), undefined, options), options);
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "schema-peek-regressions-"));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("data files", () => {
  test("lines inside a multi-line quoted .env value are not keys", async () => {
    const output = await data(".env", `API_KEY=abc\nPRIVATE_KEY="-----BEGIN KEY-----\n${SECRET}=\nc2VjcmV0dG9rZW4=\n-----END KEY-----"\nSINGLE='a\n${SECRET}=x\n'\nESCAPED="a\\"b"\nOTHER=1\n`);
    expect(output).toBe("env observed\nAPI_KEY :1\nPRIVATE_KEY :2\nSINGLE :6\nESCAPED :9\nOTHER :10");
    expect(output).not.toContain(SECRET);
  });

  test("a first CSV row of values prints column_N, with one note", async () => {
    const output = await data("rows.csv", `alice@example.com,https://x.example/${SECRET},42,${"x".repeat(65)},name\nbob@example.com,tok,43,y,z\n`);
    expect(output).toBe("csv observed\ncolumn_1: string\ncolumn_2: string\ncolumn_3: integer\ncolumn_4: string\ncolumn_5: string\n[first row read as header: --no-header if it is data]");
    expect(output).not.toContain(SECRET);
    expect(await data("years.csv", "region,2023,2024\neu,1,2\n")).toBe("csv observed\nregion: string\ncolumn_2: integer\ncolumn_3: integer\n[first row read as header: --no-header if it is data]");
    expect(await data("plain.csv", "id,email\n1,a@b.c\n")).toBe("csv observed\nid: integer\nemail: string");
  });

  test("JSON, JSONL and YAML with a UTF-8 BOM, and JSON in UTF-16, parse", async () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    expect(await data("bom.json", Buffer.concat([bom, Buffer.from('{"a":1}')]))).toBe("json observed\na: integer");
    expect(await data("bom.jsonl", Buffer.concat([bom, Buffer.from('{"a":1}\n{"a":2}\n')]))).toBe("jsonl observed\n$: object[]\n a: integer");
    expect(await data("bom.yaml", Buffer.concat([bom, Buffer.from("a: 1\n")]))).toBe("yaml observed\na: integer");
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"a":1}', "utf16le")]);
    expect(await data("u16le.json", utf16le)).toBe("json observed\na: integer");
    const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('{"b":true}', "utf16le").swap16()]);
    expect(await data("u16be.json", utf16be)).toBe("json observed\nb: boolean");
    const contract = await write("bom-openapi.json", Buffer.concat([bom, Buffer.from('{"openapi":"3.0.0","paths":{}}')]));
    expect(await main([contract])).toBe("openapi-3.0.0 declared");
  });

  test("a > inside an XML attribute value keeps the element's attributes", async () => {
    const output = await data("a.xml", `<r><a b="x>y" c='${SECRET}'>${SECRET}</a></r>`);
    expect(output).toBe("xml observed\nr :1\n a :1\n  @b\n  @c");
  });
});

describe("contracts", () => {
  test("$schema alone is data; a JSON Schema needs a structural keyword; title never prints", async () => {
    const config = await write("cfg.json", JSON.stringify({ $schema: "http://x", title: SECRET, name: SECRET, list: [1, 2] }));
    const output = await main([config]);
    expect(output).toBe("json observed\n$schema: string\ntitle: string\nname: string\nlist: integer[]");
    const biomeLike = await write("biome.json", JSON.stringify({ $schema: "https://biomejs.dev/schemas/2.0.0/schema.json", linter: { enabled: true } }));
    expect(await main([biomeLike])).toBe("json observed\n$schema: string\nlinter: object\n enabled: boolean");
    const schema = await write("s.schema.json", JSON.stringify({ $schema: "x", title: SECRET, type: "object", properties: { id: { type: "string" } } }));
    expect(await main([schema])).toBe("json-schema declared\nschema object\n id?: string");
    const nested = await write("nested.yaml", `data:\n  paths: [${SECRET}]\n`);
    expect(await main([nested])).toBe("yaml observed\ndata: object\n paths: string[]");
  });

  test("an OpenAPI version that is not a plain number stays out of the header", async () => {
    const output = await api("bad-version.json", JSON.stringify({ openapi: `3.1.0\n${SECRET}`, paths: {} }));
    expect(output).toBe("openapi declared");
    expect(await api("v.yaml", "swagger: '2.0'\npaths: {}\n")).toBe("openapi-2.0 declared");
  });

  test("GraphQL types stop at a default, and bodies with nested braces keep their fields", async () => {
    const output = await api("t.graphql", `"""desc ${SECRET}"""
type Query { user(id: ID! = "${SECRET}", filter: Filter = {active: true}): User  # c ${SECRET}
  other: String @deprecated(reason: "${SECRET}") }
input Filter { a: Int=42, b: Role=ADMIN, c: String = "${SECRET}" d: [String!]! }
enum Role { ADMIN USER @deprecated }
`);
    expect(output).toBe("graphql declared\ntype Query :2\n user: User :2\n other: String :3\ninput Filter :4\n a: Int :4\n b: Role :4\n c: String :4\n d: [String!]! :4\nenum Role members=2 :5");
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain("ADMIN");
  });

  test("protobuf comments are masked, and nested messages, oneofs and rpcs with options are kept", async () => {
    const output = await api("t.proto", `syntax = "proto3";
// message Fake { string leak = 1; }
/* message Other { string ${SECRET} = 1; } */
message Outer {
  string a = 1;
  message Inner { int32 z = 1; }
  oneof choice { string s = 2; int32 n = 3; }
  repeated string tags = 4;
  map<string, int32> m = 5;
  Inner inner = 6 [default = "${SECRET}"];
  string last = 7;
}
enum Color { RED = 0; GREEN = 1; }
service Svc {
  rpc A(Req) returns (Res) { option (google.api.http) = { get: "/v1/${SECRET}" }; }
  rpc B(Req) returns (stream Res);
}
`);
    expect(output).toBe(`protobuf declared
message Outer :4
 a: string :5
 message Inner :6
  z: int32 :6
 oneof choice :7
  s: string :7
  n: int32 :7
 tags: string repeated :8
 m: map<string, int32> :9
 inner: Inner :10
 last: string :11
enum Color members=2 :13
service Svc :14
 rpc A: Req -> Res :15
 rpc B: Req -> stream Res :16`);
    expect(output).not.toContain("Fake");
    expect(output).not.toContain(SECRET);
  });
});

describe("access levels", () => {
  test("--access allows inputs at or below its level, and names the level a refused file needs", async () => {
    const contract = await write("c.yaml", "openapi: 3.0.0\npaths: {}\n");
    expect(await main([contract, "--access", "observed"])).toBe("openapi-3.0.0 declared");
    expect(await main([contract, "--access", "metadata"])).toBe("openapi-3.0.0 declared");
    const payload = await write("payload.json", JSON.stringify([{ id: SECRET }]));
    await expect(main([payload, "--access", "declared"])).rejects.toThrow("payload.json is JSON data, not an OpenAPI or JSON Schema contract; reading it needs --access observed");
    await expect(main([payload, "--access", "metadata"])).rejects.toThrow("json needs --access observed; --access metadata does not allow it");
    const sqlite = join(directory, "access.db");
    new Database(sqlite, { create: true }).close();
    expect(await main([sqlite, "--access", "observed"])).toBe("sqlite metadata");
    await expect(main([sqlite, "--access", "declared"])).rejects.toThrow("A database catalog needs --access metadata");
  });
});

describe("databases", () => {
  test("enum and set types print without their literals in every engine", () => {
    const result: PeekResult = {
      format: "mysql",
      access: "metadata",
      nodes: [
        { kind: "column", name: "a", dataType: `enum('${SECRET}','b-1','42x')` },
        { kind: "column", name: "b", dataType: `SET('${SECRET}','x)y')` },
        { kind: "column", name: "c", dataType: "varchar(20)" },
      ],
    };
    expect(renderPeek(result, options)).toBe("mysql metadata\na: enum\nb: set\nc: varchar(20)");
    expect(renderPeek(result, { ...options, names: "hash" })).not.toContain(SECRET);
  });

  test("-s is bound as a parameter for Bun SQL and escaped per engine as text", () => {
    const attack = "\\' OR 1=1 -- ";
    const mysqlText = catalogQuery("mysql", { value: attack, bind: false }).text;
    expect(mysqlText).toContain("AND c.TABLE_NAME = '\\\\'' OR 1=1 -- '\n");
    const postgresText = catalogQuery("postgres", { value: attack, bind: false }).text;
    expect(postgresText).toContain("AND c.relname = E'\\\\'' OR 1=1 -- '\n");
    expect(catalogQuery("mssql", { value: "a'b", bind: false }).text).toContain("AND c.TABLE_NAME = N'a''b'\n");
    const bound = catalogQuery("mysql", { value: attack, bind: true });
    expect(bound.text).toContain("AND c.TABLE_NAME = ?\n");
    expect(bound.text).not.toContain("OR 1=1");
    expect(bound.parameters).toEqual([attack]);
    expect(catalogQuery("postgres", { value: attack, bind: true }).text).toContain("AND c.relname = $1\n");
    expect(() => catalogQuery("mysql", { value: "a\0b", bind: false })).toThrow("-s takes a table name without control characters");
  });

  test("a stale SQLite view is marked unreadable and the rest still list", async () => {
    const path = join(directory, "stale.db");
    const database = new Database(path, { create: true });
    database.exec("CREATE TABLE tmp (x INT); CREATE VIEW broken AS SELECT x FROM tmp; DROP TABLE tmp; CREATE TABLE a (y INT);");
    database.close();
    const output = renderPeek(await peekDatabase({ file: path }, undefined, options), options);
    expect(output).toBe("sqlite metadata\ntable a\n y: INT\nview broken unreadable\n[incomplete]");
  });

  test("sqlcmd gets -b and the password only in its environment", () => {
    const { command, password } = sqlcmdCommand(`sqlserver://sa@db:1433/shop?password=${SECRET}`, "SELECT 1");
    expect(command.slice(0, 2)).toEqual(["sqlcmd", "-b"]);
    expect(command.join(" ")).not.toContain(SECRET);
    expect(password).toBe(SECRET);
  });
});

describe("URL passwords", () => {
  // Windows needs the fake tools compiled first, which takes longer than one test is given.
  beforeAll(() => prepareFakeTools(directory), 120_000);
  test("a query password is refused on the command line; a query user with @ is not", () => {
    expect(hasUrlPassword(`postgres://u@host.invalid/db?password=${SECRET}`)).toBe(true);
    expect(hasUrlPassword(`mysql://host/db?sslmode=require&PWD=${SECRET}`)).toBe(true);
    expect(hasUrlPassword(`sqlserver://host/db?user=sa&pass=${SECRET}`)).toBe(true);
    expect(hasUrlPassword(`mysql://app:${SECRET}?x@db/shop`)).toBe(true);
    expect(hasUrlPassword("postgres://h:5432/db?user=a@b.c")).toBe(false);
    expect(hasUrlPassword("postgres://app@h:5432/db")).toBe(false);
  });

  const FAKE_SQLGO = `#!/usr/bin/env bun
const args = process.argv.slice(2);
const stdin = args.includes("--password-stdin") ? await Bun.stdin.text() : "";
await Bun.write(process.env.FAKE_LOG, JSON.stringify({ args, stdin }));
console.error("via " + args.join(" "));
console.error("login failed for " + stdin.trim());
process.exit(2);
`;

  test("a query password from --url-env reaches sqlgo on stdin only, and is redacted from its errors", async () => {
    const bin = await mkdtemp(join(directory, "bin-"));
    await writeFakeTool(bin, "sqlgo", FAKE_SQLGO, directory);
    const log = join(bin, "log.json");
    const child = Bun.spawn([process.execPath, script, "--url-env", "DB_URL"], {
      env: { PATH: fakeToolPath(bin), FAKE_LOG: log, DB_URL: `sqlserver://db.internal/shop?user=sa&password=${SECRET}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const { args, stdin } = JSON.parse(await Bun.file(log).text()) as { args: string[]; stdin: string };
    expect(args.join(" ")).not.toContain(SECRET);
    expect(args).toContain("--password-stdin");
    expect(stdin.trim()).toBe(SECRET);
    expect(stdout).toBe("");
    expect(stderr).toContain("login failed for <redacted>");
    expect(stderr).not.toContain(SECRET);
  });
});

describe("connection failures", () => {
  // Windows needs the fake tools compiled first, which takes longer than one test is given.
  beforeAll(() => prepareFakeTools(directory), 120_000);
  async function failing(args: string[], env: Record<string, string>, sqlgo?: string) {
    const bin = await mkdtemp(join(directory, "bin-"));
    if (sqlgo) await writeFakeTool(bin, "sqlgo", sqlgo, directory);
    const child = Bun.spawn([process.execPath, script, ...args], {
      env: { PATH: fakeToolPath(bin), ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  }

  test("a URL that cannot connect names its variable and what to check, never the URL, host, user or password", async () => {
    for (const scheme of ["postgres", "mysql"]) {
      const run = await failing(["--url-env", "SHOP_DB_URL"], { SHOP_DB_URL: `${scheme}://shopuser:${SECRET}@host.invalid:5432/shop` });
      expect(run.code).not.toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("Database: Failed to connect");
      expect(run.stderr).toContain("reachable");
      expect(run.stderr).toContain("the URL in SHOP_DB_URL");
      for (const leak of [SECRET, "host.invalid", "shopuser", `${scheme}://`]) expect(run.stderr).not.toContain(leak);
    }
  });

  test("sqlgo connection errors keep the host out and name the saved connection to check", async () => {
    const sqlgo = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "conns") { console.log("name: shop\\ndriver: mssql\\nuser: shopuser\\npassword: ****"); process.exit(0); }
console.error("sqlgo: connect: ping: login failed for shopuser at host.invalid");
process.exit(2);
`;
    const viaUrl = await failing(["--url-env", "SHOP_DB_URL"], { SHOP_DB_URL: `sqlserver://shopuser:${SECRET}@host.invalid/shop` }, sqlgo);
    expect(viaUrl.stderr).toContain("the URL in SHOP_DB_URL");
    for (const leak of [SECRET, "host.invalid", "shopuser"]) expect(viaUrl.stderr).not.toContain(leak);
    const viaConn = await failing(["--conn", "shop"], {}, sqlgo);
    expect(viaConn.stderr).toContain("the saved sqlgo connection shop (sqlgo conns show shop)");
    expect(viaConn.stderr).not.toContain("shopuser");
  });

  test("other database errors get no connection hint", async () => {
    const sqlgo = `#!/usr/bin/env bun
console.error("sqlgo: query: permission denied for table orders");
process.exit(2);
`;
    const run = await failing(["--url-env", "SHOP_DB_URL"], { SHOP_DB_URL: "sqlserver://host.invalid/shop" }, sqlgo);
    expect(run.stderr).toContain("permission denied");
    expect(run.stderr).not.toContain("reachable");
  });
});
