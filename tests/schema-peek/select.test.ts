// -s on files: a path of printed names picks the part to describe. Shared YAML structure and deep nesting stay cheap.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { peekApi } from "../../skills/schema-peek/scripts/adapters/api.ts";
import { treeResult } from "../../skills/schema-peek/scripts/adapters/data.ts";
import { type RenderOptions, renderPeek } from "../../skills/schema-peek/scripts/lib/core.ts";
import { formatPath, parsePath } from "../../skills/schema-peek/scripts/lib/select.ts";
import { main } from "../../skills/schema-peek/scripts/schema-peek.ts";
import { estimateTokens } from "../../lib/tokens.ts";

const SECRET = "SELECT_PRIVATE_VALUE_4c1d";
let directory = "";

async function write(name: string, content: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, content);
  return path;
}

/** Runs the CLI and returns its error message, or fails if it printed output instead. */
async function failure(args: string[]): Promise<string> {
  try {
    return `printed: ${await main(args)}`;
  } catch (error) {
    return (error as Error).message;
  }
}

async function timed<T>(run: () => Promise<T> | T): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await run();
  return { value, ms: performance.now() - start };
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "schema-peek-select-"));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("path syntax", () => {
  test("names split at dots, a quoted name keeps its dots, and printed paths read back", () => {
    expect(parsePath("data.orders.sku")).toEqual(["data", "orders", "sku"]);
    expect(parsePath('"app.name"."x.y".z')).toEqual(["app.name", "x.y", "z"]);
    expect(parsePath('Sheet 1.@id."say \\"hi\\"".""')).toEqual(["Sheet 1", "@id", 'say "hi"', ""]);
    for (const segments of [["a.b", "c d", 'q"', "back\\slash", "", "/users/{id}"]]) expect(parsePath(formatPath(segments))).toEqual(segments);
    expect(() => parsePath("a..b")).toThrow("empty name");
    expect(() => parsePath("a.")).toThrow("ends with a dot");
    expect(() => parsePath('"a')).toThrow("does not close");
    expect(() => parsePath('"a"b')).toThrow("dot after a quoted name");
  });
});

describe("selection", () => {
  const records = () => write("records.json", JSON.stringify({
    data: [
      { id: 1, token: SECRET, orders: [{ sku: SECRET, qty: 1 }], profile: { enabled: true, "app.name": { "x.y": SECRET } } },
      { id: 2, orders: [] },
    ],
  }));

  test("a nested object, an array's item fields and a key with a dot", async () => {
    const path = await records();
    expect(await main([path, "-s", "data.profile"])).toBe("json observed path=data.profile\nprofile?: object\n enabled: boolean\n app.name: object\n  x.y: string");
    expect(await main([path, "-s", "data.orders"])).toBe("json observed path=data.orders\norders: object[]\n sku: string\n qty: integer");
    expect(await main([path, "-s", "data.orders.sku"])).toBe("json observed path=data.orders.sku\nsku: string");
    expect(await main([path, "-s", 'data.profile."app.name"."x.y"'])).toBe('json observed path=data.profile."app.name"."x.y"\nx.y: string');
  });

  test("a root that is not an object may be skipped, and JSONL selects inside its records", async () => {
    const jsonl = await write("events.jsonl", `${JSON.stringify({ id: 1, actor: { email: SECRET } })}\n`);
    expect(await main([jsonl, "-s", "actor"])).toBe("jsonl observed path=$.actor\nactor: object\n email: string");
    expect(await main([jsonl, "-s", "$.actor.email"])).toBe("jsonl observed path=$.actor.email\nemail: string");
  });

  test("an XML element and an attribute", async () => {
    const xml = await write("response.xml", `<Response requestId="${SECRET}"><Patient id="${SECRET}"><Name>${SECRET}</Name></Patient></Response>`);
    expect(await main([xml, "-s", "Response.Patient"])).toBe("xml observed path=Response.Patient\nPatient :1\n @id\n Name :1");
    expect(await main([xml, "-s", "Response.Patient.@id"])).toBe("xml observed path=Response.Patient.@id\n@id");
  });

  test("an OpenAPI operation and schema, a GraphQL type, a protobuf message and a CSV column", async () => {
    const openapi = await write("openapi.yaml", `openapi: 3.1.0
paths:
  /v1.2/users/{id}:
    get:
      operationId: getUser
      parameters: [{ name: id, in: path, required: true, schema: { type: string, example: "${SECRET}" } }]
      responses: { "200": { content: { application/json: { schema: { $ref: "#/components/schemas/User" } } } } }
components:
  schemas:
    User: { type: object, properties: { id: { type: string }, name: { type: string, default: "${SECRET}" } } }
`);
    expect(await main([openapi, "-s", '"/v1.2/users/{id}".GET'])).toBe('openapi-3.1.0 declared path="/v1.2/users/{id}".GET\nGET getUser\n id: string path\n 200 application/json: User');
    expect(await main([openapi, "-s", '"/v1.2/users/{id}".getUser.200'])).toBe('openapi-3.1.0 declared path="/v1.2/users/{id}".getUser.200\n200 application/json: User');
    expect(await main([openapi, "-s", "schemas.User"])).toBe("openapi-3.1.0 declared path=schemas.User\nUser: object\n id?: string\n name?: string");
    const graphql = await write("shop.graphql", "type Order {\n  id: ID!\n}\ntype User {\n  name: String\n}\n");
    expect(await main([graphql, "-s", "User"])).toBe("graphql declared path=User\ntype User :4\n name: String :5");
    const proto = await write("shop.proto", "message Outer {\n  message Inner { int32 z = 1; }\n  string a = 2;\n}\n");
    expect(await main([proto, "-s", "Outer.Inner"])).toBe("protobuf declared path=Outer.Inner\nmessage Inner :2\n z: int32 :2");
    const csv = await write("rows.csv", `id,note\n1,${SECRET}\n`);
    expect(await main([csv, "-s", "note"])).toBe("csv observed path=note\nnote: string");
  });

  test("an unknown name names the deepest match and lists the names there, never a value", async () => {
    const path = await records();
    const deep = await failure([path, "-s", "data.profile.missing"]);
    expect(deep).toBe("-s: no name under data.profile matches; names there: enabled, app.name");
    expect(await failure([path, "-s", "nope"])).toBe("-s: no name at the top level matches; names there: data");
    expect(await failure([path, "-s", "data.id.more"])).toBe("-s: data.id has nothing under it");
    for (const message of [deep, await failure([path, "-s", "data.token.x"])]) expect(message).not.toContain(SECRET);

    const wide = await write("wide.json", JSON.stringify(Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [`field_${index}`, SECRET]))));
    const bounded = await failure([wide, "-s", "missing", "-o", "60"]);
    expect(bounded).toStartWith("-s: no name at the top level matches; names there: field_0, field_1");
    expect(bounded).toEndWith(" [more]");
    expect(estimateTokens(bounded)).toBeLessThanOrEqual(60);
    expect(bounded).not.toContain(SECRET);
  });

  test("hashed names select by their hash only, and the path prints hashed", async () => {
    const path = await records();
    const hashed = await main([path, "--names", "hash"]);
    const [data, profile] = [/^(#[0-9a-f]{10}): object\[\]$/m.exec(hashed)?.[1], /^ (#[0-9a-f]{10})\?: object$/m.exec(hashed)?.[1]];
    expect(await main([path, "--names", "hash", "-s", `${data}.${profile}`])).toStartWith(`json observed names=hash path=${data}.${profile}\n${profile}?: object`);
    const refused = await failure([path, "--names", "hash", "-s", "data"]);
    expect(refused).toStartWith("-s: no name at the top level matches; names there: #");
    expect(refused).not.toContain("names there: data");
  });

  test("a selection keeps the -o budget and ends in [more] when it does not fit", async () => {
    const wide = await write("nested.json", JSON.stringify({ outer: { inner: Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`field_${index}`, index])) }, other: 1 }));
    const output = await main([wide, "-s", "outer.inner", "-o", "80"]);
    expect(output).toStartWith("json observed path=outer.inner\ninner: object\n field_0: integer\n");
    expect(output).toEndWith("\n[more]");
    expect(estimateTokens(output)).toBeLessThanOrEqual(80);
    expect(output).not.toContain("other");
  });

  test("a value never prints in output or errors, by the CLI on stdout and stderr", async () => {
    const path = await write("secret.json", JSON.stringify({ account: { id: 1, token: SECRET, [SECRET.toLowerCase()]: null } }));
    for (const select of ["account", "account.token", "account.missing", "account.token.deeper", '"account"', SECRET, `account.${SECRET}`]) {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../skills/schema-peek/scripts/schema-peek.ts"), path, "-s", select], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(`${stdout}${stderr}`).not.toContain(SECRET);
      expect(`${stdout}${stderr}`).toContain("account");
    }
  });
});

describe("shared YAML structure", () => {
  /** 30 levels, each 9 references to the level below: 9^29 paths through 30 objects. */
  function laughs(): unknown {
    let level: unknown = ["x"];
    for (let index = 1; index < 30; index++) level = Array(9).fill(level);
    return { top: level };
  }

  function keys(): unknown {
    let level: unknown = { v: 1 };
    for (let index = 1; index < 30; index++) level = Object.fromEntries(Array.from({ length: 9 }, (_, key) => [`f${key}`, level]));
    return { top: level };
  }

  const options: RenderOptions = { maxOutput: 200, names: "show" };

  test("shared structure 30 levels deep is described once per object and rendered only up to the budget", async () => {
    const lists = await timed(() => renderPeek(treeResult("yaml", laughs()), options));
    expect(lists.value).toBe(`yaml observed\ntop: string${"[]".repeat(30)}`);
    expect(lists.ms).toBeLessThan(500);
    const fields = await timed(() => renderPeek(treeResult("yaml", keys()), options));
    expect(fields.value).toStartWith("yaml observed\ntop: object\n f0: object\n  f0: object\n");
    expect(fields.value).toEndWith("\n[more]");
    expect(estimateTokens(fields.value)).toBeLessThanOrEqual(200);
    expect(fields.ms).toBeLessThan(500);
  });

  test("YAML files with aliases under one key and under distinct keys finish fast with [more]", async () => {
    const aliases = (levels: number, fan: number, distinct: boolean) => {
      let text = distinct ? "k0: &a0 {v: 1}\n" : "k0: &a0 [x]\n";
      for (let level = 1; level < levels; level++) {
        const refs = Array.from({ length: fan }, (_, index) => (distinct ? `f${index}: *a${level - 1}` : `*a${level - 1}`));
        text += distinct ? `k${level}: &a${level} {${refs.join(", ")}}\n` : `k${level}: &a${level} [${refs.join(", ")}]\n`;
      }
      return text;
    };
    // The largest of each shape that Bun's YAML parser accepts: 9^7 and 9^6 alias expansions, and 2^19.
    for (const [name, text] of [["lists.yaml", aliases(8, 9, false)], ["keys.yaml", aliases(7, 9, true)], ["pairs.yaml", aliases(20, 2, true)]] as const) {
      await write(name, text);
      const { value, ms } = await timed(() => main([join(directory, name), "-o", "100"]));
      expect(ms).toBeLessThan(800);
      expect(value).toStartWith("yaml observed\n");
      if (name !== "lists.yaml") expect(value).toEndWith("\n[more]");
      else expect(value).toEndWith(`k7: string${"[]".repeat(8)}`);
    }
    const selected = await main([join(directory, "keys.yaml"), "-s", "k6.f8.f8", "-o", "60"]);
    expect(selected).toStartWith("yaml observed path=k6.f8.f8\nf8: object\n f0: object\n");
    expect(selected).toEndWith("\n[more]");
  });

  test("a billion-laughs file that Bun's parser refuses fails fast with a message that says so", async () => {
    let text = "l0: &a0 [x]\n";
    for (let level = 1; level < 30; level++) text += `l${level}: &a${level} [${Array(9).fill(`*a${level - 1}`).join(", ")}]\n`;
    const path = await write("laughs.yaml", text);
    const run = await timed(() => failure([path]));
    expect(run.value).toBe("YAML aliases expand to too many nodes for Bun's YAML parser, which refuses the file; source text was not included");
    expect(run.ms).toBeLessThan(800);
  });

  test("an OpenAPI schema whose properties alias the level below lists once per schema", async () => {
    let text = "openapi: 3.1.0\npaths: {}\ncomponents:\n  schemas:\n    L0: &s0 { type: object, properties: { v: { type: integer } } }\n";
    // 7 levels of 5 properties and a 5-way oneOf: 10^6 paths, the most Bun's parser accepts in this shape.
    for (let level = 1; level < 7; level++) {
      text += `    L${level}: &s${level} { type: object, properties: { ${Array.from({ length: 5 }, (_, index) => `p${index}: *s${level - 1}`).join(", ")} }, oneOf: [${Array(5).fill(`*s${level - 1}`).join(", ")}] }\n`;
    }
    const path = await write("aliased.openapi.yaml", text);
    const { value, ms } = await timed(() => main([path, "-s", "schemas.L6", "-o", "80"]));
    expect(ms).toBeLessThan(800);
    expect(value).toStartWith("openapi-3.1.0 declared path=schemas.L6\nL6: object\n p0?: object\n  p0?: object\n");
    expect(value).toEndWith("\n[more]");
  });
});

describe("nesting in contracts", () => {
  test("protobuf messages nested past the guard stop with an error, not a stack overflow", async () => {
    const proto = await write("deep.proto", `${"message M { ".repeat(5_000)}${"}".repeat(5_000)}`);
    await expect(peekApi(proto, undefined, { maxOutput: 400, names: "show" })).rejects.toThrow("Nested more than 1,000 levels deep");
  });

  test("GraphQL braces nested deep in a default are scanned without recursion", async () => {
    const graphql = await write("deep.graphql", `type Q { a: Int = ${"{a: ".repeat(20_000)}1${"}".repeat(20_000)} b: String }\n`);
    expect(await main([graphql])).toBe("graphql declared\ntype Q :1\n a: Int :1\n b: String :1");
  });
});
