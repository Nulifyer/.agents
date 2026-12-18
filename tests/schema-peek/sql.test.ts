// SQL schema files and dumps. Every fixture plants values marked CANARY, and none may print.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { open as openFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { type SqlStatement, sqlScanner } from "../../skills/schema-peek/scripts/lib/sql-scan.ts";
import { main } from "../../skills/schema-peek/scripts/schema-peek.ts";

const generated = join(import.meta.dir, "fixtures/generated");
const script = join(import.meta.dir, "../../skills/schema-peek/scripts/schema-peek.ts");
const DIALECT_FIXTURES = ["pg-dump.sql", "mysqldump.sql", "sqlserver.sql", "sqlite-dump.sql"];
let directory = "";

async function peek(...args: string[]): Promise<string> {
  return main([...args, "-o", "4000"]);
}

async function write(name: string, content: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, content);
  return path;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "schema-peek-sql-"));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("dialects", () => {
  test("a pg_dump file: COPY rows, dollar-quoted bodies and nested comments are skipped, ALTER TABLE keys applied", async () => {
    expect(await peek(join(generated, "pg-dump.sql"))).toBe(`sql observed
schema public
 table customers :36
  id: bigint not-null pk=1 default
  email: character varying(320) not-null
  Display Name: text
  created_at: timestamp with time zone not-null default
  tags: text[] default
  unique customers_email_key: (email) :92
  index customers_lower_email_idx: (expr) unique partial :100
 table orders :54
  id: integer not-null pk=1
  customer_id: bigint not-null fk=customers.id
  status: public.order_status not-null default
  total: numeric(12,2)
  note: text
  index orders_customer_idx: (customer_id) :98
 view open_orders :69
  id
  buyer
  email
  label
schema billing
 table invoices :62
  id: uuid not-null default
  order_id: integer fk=orders.id
  amount: numeric(12,2) generated
  seq: integer identity`);
  });

  test("a mysqldump file: versioned comments, DELIMITER triggers, view placeholders and backslash escapes", async () => {
    expect(await peek(join(generated, "mysqldump.sql"))).toBe(`sql observed
table customers :19
 id: int unsigned not-null pk=1 identity
 email: varchar(320) not-null
 tier: enum not-null default
 flags: set default
 balance: decimal(10,2) not-null default
 updated_at: timestamp default
 key: varchar(40) default
 unique customers_email: (email)
 index customers_tier_idx: (tier, email)
 index customers_ft: (email)
table orders :45
 id: bigint not-null pk=1 identity
 customer_id: int unsigned not-null fk=customers.id
 total: decimal(12,2) generated
 qty: int not-null
 channel: varchar(20) default
 index orders_customer: (customer_id)
 index orders_qty: (qty) :92
view big_orders :87
 id
 customer_id
 qty`);
  });

  test("a SQL Server script: [names], GO batches, procedure bodies, and statements with neither ; nor GO", async () => {
    expect(await peek(join(generated, "sqlserver.sql"))).toBe(`sql observed
schema dbo
 table Customers :8
  Id: int not-null pk=1 identity
  Email: nvarchar(320) not-null
  Weird]Name: nvarchar(max)
  Created: datetime2(7) not-null default
  Total: untyped generated
  Ssn: char(11)
  unique UQ_Customers_Email: (Email)
 table Audit :67
  Id: int not-null pk=1
  Msg: nvarchar(200)
 table Later :68
  Id: int
schema sales
 table Orders :26
  OrderId: bigint not-null pk=1
  CustomerId: int not-null fk=Customers.Id
  Status: varchar(20) not-null default
  Placed: datetime
  index IX_Orders_Customer: (CustomerId, Placed) partial :33
 view RecentOrders :61
  OrderId
  OrderStatus
  Email`);
  });

  test("a sqlite3 .dump file lists columns as the database adapter does for the same schema", async () => {
    const dump = await peek(join(generated, "sqlite-dump.sql"));
    expect(dump).toBe(`sql observed
table authors :3
 id: INTEGER pk=1 identity
 name: TEXT not-null unique
 bio: untyped
 group: TEXT default
table book list :5
 isbn: TEXT not-null pk=1
 author_id: INTEGER pk=2 fk=authors.id
 title: TEXT
 price: REAL
 full_title: TEXT generated
 index book_title: (title) :21
 index book_price: (price) unique partial :22
view cheap_books :19
 title
 author`);
    const path = join(directory, "from-dump.sqlite");
    const database = new Database(path, { create: true });
    // The dump's rows and its writes to sqlite_sequence are left out; bun:sqlite refuses writable_schema.
    database.exec((await readFile(join(generated, "sqlite-dump.sql"), "utf8")).replace(/^(?:INSERT|DELETE|PRAGMA|CREATE TABLE IF NOT EXISTS sqlite_sequence).*$/gm, ""));
    database.close();
    // Column lines match up to the traits only a schema file states (default, identity, unique) and not-null, which
    // SQLite adds to a WITHOUT ROWID key.
    const columns = (text: string) => text.split("\n").filter((line) => /^ (?!index |unique )[^ ].*: /.test(line)).map((line) => line.replace(/ (?:default|identity|unique|not-null)\b/g, ""));
    for (const table of ["authors", "book list"]) {
      const fromDump = columns(await peek(join(generated, "sqlite-dump.sql"), "-s", table));
      expect(fromDump.length).toBeGreaterThan(3);
      expect(fromDump).toEqual(columns(await peek(path, "-s", table)));
    }
  });

  test("no planted value from any dialect fixture prints, at any budget or name mode", async () => {
    for (const name of DIALECT_FIXTURES) {
      const source = await readFile(join(generated, name), "utf8");
      expect(source).toMatch(/canary/i);
      for (const args of [[], ["--names", "hash"], ["-o", "60"]]) {
        const output = await main([join(generated, name), ...args]);
        expect(output).not.toMatch(/canary|ghost|example\.com|O'Brien|2024-|0\.00|sysdatetime|nextval|getdate/i);
      }
    }
  });

  test("a backtick in a comment or a string does not make a PostgreSQL file MySQL", async () => {
    const path = await write(
      "backtick.sql",
      "-- see `README` for the naming rules\nCREATE TABLE \"User\" (\"createdAt\" timestamp NOT NULL, note text DEFAULT 'C:\\');\nCOMMENT ON TABLE \"User\" IS 'run `make` first';\nCREATE TABLE plain (a int);\n",
    );
    expect(await peek(path)).toBe(`sql declared
table User :2
 createdAt: timestamp not-null
 note: text default
table plain :4
 a: int`);
  });

  test("a MySQL file without a dump header is read as MySQL from its first backticked name", async () => {
    const path = await write("plain-mysql.sql", "CREATE TABLE `t` (`a b` varchar(10) DEFAULT 'it\\'s CANARY', n int DEFAULT 1);\nCREATE TABLE `u` (id int);\n");
    expect(await peek(path)).toBe(`sql declared
table t :1
 a b: varchar(10) default
 n: int default
table u :2
 id: int`);
  });
});

describe("selection, access and notes", () => {
  test("-s names a table or view, bare or schema-qualified, as for a database", async () => {
    const pg = join(generated, "pg-dump.sql");
    expect(await peek(pg, "-s", "invoices")).toBe(await peek(pg, "-s", "billing.invoices"));
    expect(await peek(pg, "-s", "open_orders")).toBe("sql observed\nview open_orders :69\n id\n buyer\n email\n label");
    expect(await peek(join(generated, "sqlserver.sql"), "-s", "customers")).toStartWith("sql observed\ntable Customers :8\n");
    await expect(peek(pg, "-s", "missing")).rejects.toThrow("No table or view named missing");
  });

  test("a schema-only file is declared; a file with rows needs --access observed", async () => {
    const schema = await write("schema.ddl", "CREATE TABLE a (id int PRIMARY KEY);\n");
    expect(await peek(schema, "--access", "declared")).toBe("sql declared\ntable a :1\n id: int pk=1");
    await expect(peek(join(generated, "pg-dump.sql"), "--access", "declared")).rejects.toThrow(
      "pg-dump.sql holds data rows (from line 80); reading past them needs --access observed",
    );
    await expect(peek(join(generated, "mysqldump.sql"), "--access", "metadata")).rejects.toThrow("needs --access observed");
  });

  test("a CREATE TABLE that cannot be read is named by line, and the listing says it is incomplete", async () => {
    const path = await write("broken.sql", "CREATE TABLE ok (id int);\nCREATE TABLE half;\nCREATE TABLE (x int);\nCREATE TABLE copy AS SELECT 'BROKEN_CANARY' AS v;\n");
    const output = await peek(path);
    expect(output).toBe("sql declared\ntable ok :1\n id: int\ntable half unparsed :2\ntable copy as-select :4\n[CREATE TABLE not parsed at :2, :3; the listing is incomplete]");
    expect(await peek(await write("empty.sql", "SELECT 1;\n"))).toBe("sql declared\n[no CREATE TABLE or CREATE VIEW found]");
    const shapes = await write("shapes.sql", "CREATE TABLE l (LIKE u INCLUDING ALL);\nCREATE TABLE p PARTITION OF u FOR VALUES IN ('SHAPE_CANARY');\nCREATE VIRTUAL TABLE d USING fts5(t);\n");
    expect(await peek(shapes)).toBe("sql declared\ntable l like=u :1\ntable p partition-of=u :2\ntable d virtual :3");
  });

  test("names hash, a whole-item budget cut, --as sql for another name, and stdin", async () => {
    const pg = join(generated, "pg-dump.sql");
    const hashed = await peek(pg, "--names", "hash", "-s", "orders");
    expect(hashed).toStartWith("sql observed names=hash\ntable #");
    expect(hashed).not.toMatch(/orders|customer|status/);
    expect(hashed).toContain(": numeric(12,2)");
    const cut = await main([pg, "-o", "60"]);
    expect(cut.split("\n").at(-1)).toBe("[more]");
    const other = await write("schema.txt", "CREATE TABLE t (a int);");
    await expect(peek(other)).rejects.toThrow("if it is one, name its format with --as");
    expect(await peek(other, "--as", "sql")).toBe("sql declared\ntable t :1\n a: int");
    const child = Bun.spawnSync([process.execPath, script, "-", "x.sql"], { stdin: Buffer.from("CREATE TABLE s (b text NOT NULL);") });
    expect(child.stdout.toString()).toBe("sql declared\ntable s :1\n b: text not-null\n");
  });

  test("literals never reach names: array subscripts, bare literals and defaults", async () => {
    const path = await write("literals.sql", `CREATE VIEW v AS SELECT arr['LIT_CANARY_1'], 42, TRUE, x.y, 'LIT_CANARY_2', "q" FROM t;
CREATE TABLE t (a text[] DEFAULT ARRAY['LIT_CANARY_3'], b int[3], c varchar(10) DEFAULT 'LIT_CANARY_4' CHECK (c <> 'LIT_CANARY_5'));`);
    expect(await peek(path)).toBe("sql declared\nview v :1\n y\n q\ntable t :2\n a: text[] default\n b: int[3]\n c: varchar(10) default");
  });
});

describe("streaming", () => {
  function statements(source: string, size: number, mysql = false): { kept: SqlStatement[]; data: number[]; open: boolean } {
    const kept: SqlStatement[] = [];
    const data: number[] = [];
    const scanner = sqlScanner((statement) => kept.push(statement), (line) => data.push(line), mysql);
    for (let offset = 0; offset < source.length; offset += size) scanner.push(source.slice(offset, offset + size));
    return { kept, data, open: scanner.end() };
  }

  test("statements, lines and data marks do not depend on where chunks split the text", async () => {
    for (const name of DIALECT_FIXTURES) {
      const source = await readFile(join(generated, name), "utf8");
      const mysql = name === "mysqldump.sql";
      const whole = statements(source, source.length + 1, mysql);
      expect(whole.kept.length).toBeGreaterThan(3);
      for (const size of [1, 7, 4095, 4097]) expect(statements(source, size, mysql)).toEqual(whole);
    }
  });

  test("kept text holds no string literal and no comment", async () => {
    const source = await readFile(join(generated, "pg-dump.sql"), "utf8");
    for (const { text } of statements(source, 64).kept) expect(text).not.toMatch(/CANARY|--|\/\*|nested/);
  });

  test("an input that ends inside a string is incomplete", async () => {
    expect(statements("CREATE TABLE a (b text DEFAULT 'open", 5).open).toBe(true);
    expect(await peek(await write("open.sql", "CREATE TABLE a (b int);\nINSERT INTO a VALUES ('never closed"))).toBe("sql observed\ntable a :1\n b: int\n[incomplete]");
  });

  test("a 40 MB dump of COPY and INSERT rows reads in seconds", async () => {
    const path = join(directory, "large.sql");
    const file = await openFile(path, "w");
    await file.write("CREATE TABLE big (id bigint NOT NULL, payload text);\nCOPY big (id, payload) FROM stdin;\n");
    const row = "1\tLARGE_CANARY; CREATE TABLE ghost (x int); 'q' \\N\n".repeat(10_000);
    for (let block = 0; block < 40; block++) await file.write(row);
    await file.write("\\.\nCREATE TABLE after_copy (id int);\n");
    const insert = `INSERT INTO big VALUES ${Array.from({ length: 10_000 }, (_, index) => `(${index}, 'LARGE_CANARY it''s; ) CREATE TABLE ghost2 (y int)')`).join(",")};\n`;
    for (let block = 0; block < 40; block++) await file.write(insert);
    await file.write("CREATE INDEX big_id ON big (id);\n");
    await file.close();
    const started = performance.now();
    const output = await peek(path);
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(output).toBe("sql observed\ntable big :1\n id: bigint not-null\n payload: text\n index big_id: (id) :400045\ntable after_copy :400004\n id: int");
  });
});
