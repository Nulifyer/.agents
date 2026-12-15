// Fake sqlgo for tests. FAKE_SQLGO_MODE selects the behavior; FAKE_SQLGO_DOC is the doc JSON for "ok";
// FAKE_SQLGO_ROWS holds the result of each statement of a sectioned catalog query, in order, as {"text in the statement": rows}.
const mode = process.env.FAKE_SQLGO_MODE ?? "ok";
const args = process.argv.slice(2);
if (args[0] === "conns" && args[1] === "list") {
  const rows = [
    { name: "Catalog", driver: "mssql", host: "SQL1.example.org", port: "1433", database: "", ssh: "", user: "secret-user" },
    { name: "Other", driver: "sqlserver", host: "SQL2.example.org", port: "1433", database: "x", ssh: "", user: "u" },
    { name: "Pg", driver: "postgres", host: "pg.example.org", port: "5432", database: "shop", ssh: "", user: "u" },
    { name: "Pg2", driver: "postgres", host: "pg.example.org", port: "5433", database: "shop", ssh: "", user: "u" },
    { name: "Ora", driver: "oracle", host: "ora.example.org", port: "1521", database: "x", ssh: "", user: "u" },
  ];
  process.stdout.write(`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  process.exit(0);
}
const sql = await new Response(Bun.stdin.stream()).text();
if (process.env.FAKE_SQLGO_ROWS) {
  const results = JSON.parse(process.env.FAKE_SQLGO_ROWS) as Record<string, object[]>;
  const hit = Object.keys(results).find((text) => sql.includes(text));
  process.stdout.write((hit ? results[hit]! : []).map((r) => `${JSON.stringify(r)}\n`).join(""));
  process.exit(0);
}
const doc = process.env.FAKE_SQLGO_DOC ?? JSON.stringify({ database: "db1", serverVersion: "16", collation: "SQL_Latin1_General_CP1_CI_AS", objects: [{ schema: "dbo", name: "T", kind: "table", comment: null, columns: [], indexes: null, foreignKeys: null }], modules: null });
if (mode === "ok") { process.stdout.write(`${JSON.stringify({ doc })}\n`); process.exit(0); }
if (mode === "exit3") { process.stderr.write("sqlgo: query: mssql: Database 'nope' does not exist. (911)\n"); process.exit(3); }
if (mode === "exit5") { process.stdout.write(`${JSON.stringify({ doc })}\n`); process.stderr.write("sqlgo: row cap 2 reached; truncating output\n"); process.exit(5); }
if (mode === "tworows") { process.stdout.write(`${JSON.stringify({ doc })}\n${JSON.stringify({ doc })}\n`); process.exit(0); }
if (mode === "badcol") { process.stdout.write(`${JSON.stringify({ x: 1 })}\n`); process.exit(0); }
process.exit(9);
