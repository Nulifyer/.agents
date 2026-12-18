// Catalog structure of SQLite files and PostgreSQL, MySQL, MariaDB, and SQL Server servers. Reads catalogs only, never rows.
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { requireAccess, type PeekNode, type PeekResult, type RenderOptions } from "../lib/core.ts";

export const SQLITE_EXTENSIONS = [".sqlite", ".sqlite3", ".db"];

type Engine = "postgres" | "mysql" | "mssql" | "sqlite";

/** A database to read: a local SQLite file, a server URL (with the environment variable that held it), or a saved sqlgo connection. */
export type DatabaseTarget = { file: string } | { url: string; env?: string } | { conn: string };

/** One catalog row per column, the same shape for every server engine. */
type CatalogRow = { schema_name: string; table_name: string; kind: string; column_name: string; data_type: string; not_null: unknown; pk: unknown; fk: unknown };

const SERVER_URL = /^(postgres(?:ql)?|mysql|mariadb|sqlserver|mssql):\/\//i;

export function isServerUrl(target: string): boolean {
  return SERVER_URL.test(target);
}

function engineOfUrl(url: string): Engine {
  const scheme = SERVER_URL.exec(url)?.[1]?.toLowerCase() ?? "";
  if (scheme.startsWith("postgres")) return "postgres";
  if (scheme === "mysql" || scheme === "mariadb") return "mysql";
  return "mssql";
}

function engineOfDriver(driver: string): Engine {
  const value = driver.toLowerCase();
  if (/postgres|^pg/.test(value)) return "postgres";
  if (/mysql|maria/.test(value)) return "mysql";
  if (/mssql|sqlserver|azuresql/.test(value)) return "mssql";
  if (/sqlite/.test(value)) return "sqlite";
  throw new Error(`sqlgo driver ${driver} is not supported; schema-peek reads postgres, mysql, mariadb, mssql, and sqlite`);
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The -s table name as SQL text, for sqlgo and sqlcmd, which take no parameters. MySQL reads a backslash as an escape
 * unless NO_BACKSLASH_ESCAPES is set; doubling both backslashes and quotes is safe in either mode. PostgreSQL E'' strings
 * always read backslash escapes, whatever standard_conforming_strings says.
 */
export function focusLiteral(engine: Engine, value: string): string {
  if ([...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) throw new Error("-s takes a table name without control characters");
  if (engine === "mysql") return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
  if (engine === "postgres") return `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
  if (engine === "mssql") return `N${literal(value)}`;
  return literal(value);
}

/** How the -s value reaches the server: a bound parameter where the client takes one, otherwise escaped text. */
type Focus = { value: string; bind: boolean };

/** Catalog query per engine, with the parameters to bind. */
export function catalogQuery(engine: Engine, focus: Focus | undefined): { text: string; parameters: string[] } {
  const parameters = focus?.bind ? [focus.value] : [];
  const placeholder = focus === undefined ? "" : focus.bind ? (engine === "postgres" ? "$1" : "?") : focusLiteral(engine, focus.value);
  return { text: catalogText(engine, focus === undefined ? undefined : placeholder), parameters };
}

/** `focus` is SQL already: a placeholder or an escaped literal. */
function catalogText(engine: Engine, focus: string | undefined): string {
  if (engine === "postgres") {
    return `SELECT n.nspname AS schema_name, c.relname AS table_name,
  CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END AS kind,
  a.attname AS column_name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
  CASE WHEN a.attnotnull THEN 1 ELSE 0 END AS not_null,
  COALESCE((SELECT k.n FROM pg_catalog.pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, n)
     WHERE i.indrelid = c.oid AND i.indisprimary AND k.attnum = a.attnum), 0) AS pk,
  (SELECT rc.relname || '.' || ra.attname FROM pg_catalog.pg_constraint co
     CROSS JOIN LATERAL unnest(co.conkey, co.confkey) AS k(attnum, refattnum)
     JOIN pg_catalog.pg_class rc ON rc.oid = co.confrelid
     JOIN pg_catalog.pg_attribute ra ON ra.attrelid = co.confrelid AND ra.attnum = k.refattnum
     WHERE co.conrelid = c.oid AND co.contype = 'f' AND k.attnum = a.attnum LIMIT 1) AS fk
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'f', 'v', 'm') AND NOT c.relispartition
  AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'${focus === undefined ? "" : `\n  AND c.relname = ${focus}`}
ORDER BY 1, 2, a.attnum`;
  }
  if (engine === "mysql") {
    return `SELECT c.TABLE_SCHEMA AS schema_name, c.TABLE_NAME AS table_name,
  CASE WHEN t.TABLE_TYPE = 'VIEW' THEN 'view' ELSE 'table' END AS kind,
  c.COLUMN_NAME AS column_name, c.COLUMN_TYPE AS data_type,
  CASE WHEN c.IS_NULLABLE = 'NO' THEN 1 ELSE 0 END AS not_null,
  COALESCE((SELECT k.ORDINAL_POSITION FROM information_schema.KEY_COLUMN_USAGE k
     WHERE k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME AND k.CONSTRAINT_NAME = 'PRIMARY' LIMIT 1), 0) AS pk,
  (SELECT CONCAT(k.REFERENCED_TABLE_NAME, '.', k.REFERENCED_COLUMN_NAME) FROM information_schema.KEY_COLUMN_USAGE k
     WHERE k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME AND k.REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1) AS fk
FROM information_schema.COLUMNS c
JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
WHERE c.TABLE_SCHEMA NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys')
  AND (DATABASE() IS NULL OR c.TABLE_SCHEMA = DATABASE())${focus === undefined ? "" : `\n  AND c.TABLE_NAME = ${focus}`}
ORDER BY 1, 2, c.ORDINAL_POSITION`;
  }
  if (engine === "mssql") {
    return `SET NOCOUNT ON;
SELECT c.TABLE_SCHEMA AS schema_name, c.TABLE_NAME AS table_name,
  CASE WHEN t.TABLE_TYPE = 'VIEW' THEN 'view' ELSE 'table' END AS kind,
  c.COLUMN_NAME AS column_name,
  c.DATA_TYPE + CASE WHEN c.CHARACTER_MAXIMUM_LENGTH = -1 THEN '(max)'
    WHEN c.CHARACTER_MAXIMUM_LENGTH IS NOT NULL THEN '(' + CAST(c.CHARACTER_MAXIMUM_LENGTH AS varchar(12)) + ')'
    WHEN c.DATA_TYPE IN ('decimal', 'numeric') THEN '(' + CAST(c.NUMERIC_PRECISION AS varchar(4)) + ',' + CAST(c.NUMERIC_SCALE AS varchar(4)) + ')'
    ELSE '' END AS data_type,
  CASE WHEN c.IS_NULLABLE = 'NO' THEN 1 ELSE 0 END AS not_null,
  COALESCE((SELECT TOP 1 k.ORDINAL_POSITION FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
     JOIN INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc ON tc.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND tc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
     WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME), 0) AS pk,
  (SELECT TOP 1 OBJECT_NAME(f.referenced_object_id) + '.' + COL_NAME(f.referenced_object_id, f.referenced_column_id)
     FROM sys.foreign_key_columns f
     WHERE f.parent_object_id = OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME))
       AND f.parent_column_id = COLUMNPROPERTY(OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'ColumnId')) AS fk
FROM INFORMATION_SCHEMA.COLUMNS c
JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
WHERE c.TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')${focus === undefined ? "" : `\n  AND c.TABLE_NAME = ${focus}`}
ORDER BY 1, 2, c.ORDINAL_POSITION;`;
  }
  return `SELECT 'main' AS schema_name, m.name AS table_name, m.type AS kind, p.name AS column_name, p.type AS data_type,
  p."notnull" AS not_null, p.pk AS pk,
  (SELECT f."table" || '.' || f."to" FROM pragma_foreign_key_list(m.name) f WHERE f."from" = p.name LIMIT 1) AS fk
FROM sqlite_schema m JOIN pragma_table_xinfo(m.name) p
WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%'${focus === undefined ? "" : ` AND m.name = ${focus}`}
ORDER BY 2, p.cid`;
}

/** Query keys that carry a password, as in postgres://host/db?password=secret. */
export const PASSWORD_QUERY_KEYS = ["password", "pwd", "pass"];
const USER_QUERY_KEYS = ["user", "username", "uid"];

function queryValues(parsed: URL, keys: string[]): string[] {
  return [...parsed.searchParams].filter(([key]) => keys.includes(key.toLowerCase())).map(([, value]) => value).filter(Boolean);
}

/** The password from the userinfo or the query, and the URL without either. */
function splitPassword(url: string): { url: URL; password: string } {
  const parsed = new URL(url);
  const password = parsed.password ? decodeURIComponent(parsed.password) : queryValues(parsed, PASSWORD_QUERY_KEYS)[0] ?? "";
  parsed.password = "";
  for (const key of [...parsed.searchParams.keys()]) if (PASSWORD_QUERY_KEYS.includes(key.toLowerCase())) parsed.searchParams.delete(key);
  return { url: parsed, password };
}

/** Secrets to strip from messages: the URL with and without its password, the password, the user, and the host. */
function urlSecrets(url: string): string[] {
  const secrets = [url];
  try {
    const parsed = new URL(url);
    if (parsed.hostname) secrets.push(parsed.hostname);
    if (parsed.password) secrets.push(parsed.password, decodeURIComponent(parsed.password));
    for (const value of queryValues(parsed, PASSWORD_QUERY_KEYS)) secrets.push(value, encodeURIComponent(value));
    if (parsed.username) secrets.push(...userSecrets(decodeURIComponent(parsed.username)), parsed.username);
    for (const value of queryValues(parsed, USER_QUERY_KEYS)) secrets.push(...userSecrets(value), encodeURIComponent(value));
    parsed.password = "";
    secrets.push(parsed.toString(), splitPassword(url).url.toString());
  } catch {
    // An unparsable URL is still redacted as a whole.
  }
  return secrets;
}

/** A user name of one or two characters is matched only next to "@", ":", "=" or quotes, so short words survive. */
function userSecrets(user: string): string[] {
  return [user, `${user}@`, `${user}:`, `=${user}`, `'${user}'`, `"${user}"`];
}

function redact(message: string, secrets: string[]): string {
  const ordered = [...new Set(secrets)].filter((secret) => secret.length > 2).sort((left, right) => right.length - left.length);
  return ordered.reduce((text, secret) => text.replaceAll(secret, "<redacted>"), message);
}

async function viaBunSql(url: string, engine: "postgres" | "mysql", query: { text: string; parameters: string[] }): Promise<CatalogRow[]> {
  const scheme = SERVER_URL.exec(url)?.[1]?.toLowerCase();
  // A query-string password moves into the userinfo, where every driver reads it.
  const { url: plain, password } = splitPassword(url);
  if (password) plain.password = encodeURIComponent(password);
  const sql = new SQL(plain.toString(), { adapter: scheme === "mariadb" ? "mariadb" : engine, max: 1, connectionTimeout: 15, idleTimeout: 1 });
  try {
    return [...await sql.unsafe<CatalogRow[]>(query.text, query.parameters)];
  } finally {
    await sql.close();
  }
}

async function run(command: string[], options: { stdin?: string; env?: Record<string, string> } = {}): Promise<string> {
  const child = Bun.spawn(command, {
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...options.env },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`${command[0]} exited ${code}: ${(stderr || stdout).trim().split("\n").slice(-3).join(" ")}`);
  return stdout;
}

const CATALOG_COLUMNS = ["schema_name", "table_name", "kind", "column_name", "data_type", "not_null", "pk", "fk"] as const;

function jsonlRows(output: string): CatalogRow[] {
  return output.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as CatalogRow);
}

/** sqlgo with a saved connection, or with a URL whose password, from the userinfo or the query, goes over stdin. */
async function viaSqlgo(target: { conn: string } | { url: string }, query: string): Promise<CatalogRow[]> {
  const base = ["sqlgo", "exec", "-q", query, "--format", "jsonl", "--timeout", "60s"];
  if ("conn" in target) return jsonlRows(await run([...base, "-c", target.conn]));
  const { url, password } = splitPassword(target.url);
  return jsonlRows(await run([...base, "--dsn", url.toString(), ...(password ? ["--password-stdin"] : [])], { stdin: password ? `${password}\n` : undefined }));
}

/** go-sqlcmd with the password in SQLCMDPASSWORD, never on the command line. -b makes a query error exit non-zero. */
export function sqlcmdCommand(url: string, query: string): { command: string[]; password: string } {
  const { url: parsed, password } = splitPassword(url);
  const database = parsed.searchParams.get("database") ?? decodeURIComponent(parsed.pathname.slice(1));
  const command = ["sqlcmd", "-b", "-S", parsed.port ? `${parsed.hostname},${parsed.port}` : parsed.hostname, "-Q", query, "-W", "-h", "-1", "-s", "\t"];
  if (database) command.push("-d", database);
  if (parsed.username) command.push("-U", decodeURIComponent(parsed.username));
  return { command, password };
}

async function viaSqlcmd(url: string, query: string): Promise<CatalogRow[]> {
  const { command, password } = sqlcmdCommand(url, query);
  const output = await run(command, { env: password ? { SQLCMDPASSWORD: password } : {} });
  return output.split(/\r?\n/).filter((line) => line.includes("\t")).map((line) => {
    const values = line.split("\t");
    return Object.fromEntries(CATALOG_COLUMNS.map((column, index) => [column, values[index] === "NULL" ? null : values[index]])) as CatalogRow;
  });
}

async function serverRows(target: { url: string } | { conn: string }, table: string | undefined, secrets: string[]): Promise<{ engine: Engine; rows: CatalogRow[] }> {
  const text = (engine: Engine) => catalogQuery(engine, table === undefined ? undefined : { value: table, bind: false }).text;
  const sqlgo = Bun.which("sqlgo");
  if ("conn" in target) {
    if (!sqlgo) throw new Error("--conn needs sqlgo on PATH; pass the connection URL with --url-env VAR instead");
    // `conns show` masks the password; only its driver line is read.
    const shown = await run(["sqlgo", "conns", "show", target.conn]);
    const user = /^user:[ \t]*(\S+)/m.exec(shown)?.[1];
    if (user) secrets.push(...userSecrets(user));
    const engine = engineOfDriver(/^driver:\s*(\S+)/m.exec(shown)?.[1] ?? "unknown");
    return { engine, rows: await viaSqlgo(target, text(engine)) };
  }
  const engine = engineOfUrl(target.url);
  if (engine === "postgres" || engine === "mysql") {
    const query = catalogQuery(engine, table === undefined ? undefined : { value: table, bind: true });
    return { engine, rows: await viaBunSql(target.url, engine, query) };
  }
  if (sqlgo) return { engine, rows: await viaSqlgo(target, text(engine)) };
  if (Bun.which("sqlcmd")) return { engine, rows: await viaSqlcmd(target.url, text(engine)) };
  throw new Error("SQL Server needs sqlgo (github.com/Nulifyer/sqlgo) or sqlcmd (github.com/microsoft/go-sqlcmd) on PATH");
}

/** Bun SQL says only "Failed to connect"; sqlgo prefixes connection errors with "connect:". */
function isConnectionFailure(error: unknown, message: string): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (typeof code === "string" && /_CONNECTION_(?:REFUSED|TIMEOUT|CLOSED)$/.test(code)) || /Failed to connect|\bconnect: /.test(message);
}

/** What to check after a failed connection. Names the variable or saved connection, never what it holds. */
function connectionHint(target: { url: string; env?: string } | { conn: string }): string {
  const source =
    "conn" in target
      ? `the saved sqlgo connection ${target.conn} (sqlgo conns show ${target.conn})`
      : target.env
        ? `the URL in ${target.env}`
        : "the URL";
  return `Check that the server is running and reachable from this machine, and that ${source} has the right host, port, database, user and password.`;
}

const truthy = (value: unknown) => value !== null && value !== undefined && value !== "" && value !== "0" && value !== 0 && value !== false;

function catalogNodes(rows: CatalogRow[]): PeekNode[] {
  const schemas = new Map<string, Map<string, PeekNode>>();
  for (const row of rows) {
    const tables = schemas.get(row.schema_name) ?? new Map<string, PeekNode>();
    schemas.set(row.schema_name, tables);
    const table = tables.get(row.table_name) ?? { kind: String(row.kind).toLowerCase() === "view" ? "view" : "table", name: row.table_name, children: [] };
    tables.set(row.table_name, table);
    const traits = [
      ...(truthy(row.not_null) ? ["not-null"] : []),
      ...(truthy(row.pk) ? [`pk=${row.pk}`] : []),
      ...(truthy(row.fk) ? [`fk=${row.fk}`] : []),
    ];
    table.children?.push({ kind: "column", name: row.column_name, dataType: row.data_type || "untyped", traits });
  }
  if (schemas.size === 1) return [...[...schemas.values()][0]?.values() ?? []];
  return [...schemas].map(([schema, tables]): PeekNode => ({ kind: "schema", name: schema, children: [...tables.values()] }));
}

type SqliteObject = { name: string; type: "table" | "view" };

/** Local SQLite through bun:sqlite, read-only, with indexes and generated columns. */
function sqliteResult(path: string, tableFocus?: string): PeekResult {
  const database = new Database(path, { readonly: true, strict: true });
  try {
    const objects = database.query<SqliteObject, []>(
      "SELECT name, type FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
    ).all().filter((item) => !tableFocus || item.name === tableFocus);
    if (tableFocus && objects.length === 0) throw new Error(`No table or view named ${tableFocus}`);
    let incomplete = false;
    const nodes = objects.map((item): PeekNode => {
      try {
        return sqliteObject(database, item);
      } catch {
        // A view over a dropped table fails here; the rest still list. The SQLite message is not printed.
        incomplete = true;
        return { kind: item.type, name: item.name, traits: ["unreadable"] };
      }
    });
    return { format: "sqlite", access: "metadata", nodes, incomplete };
  } finally {
    database.close();
  }
}

function sqliteObject(database: Database, item: SqliteObject): PeekNode {
  type Column = { name: string; type: string; notnull: number; pk: number; hidden: number };
  const foreign = new Map(database.query<{ from: string; table: string; to: string }, []>(`PRAGMA foreign_key_list(${literal(item.name)})`).all().map((key) => [key.from, key]));
  const children = database.query<Column, []>(`PRAGMA table_xinfo(${literal(item.name)})`).all().map((column): PeekNode => {
    const key = foreign.get(column.name);
    const traits = [
      ...(column.notnull ? ["not-null"] : []),
      ...(column.pk ? [`pk=${column.pk}`] : []),
      ...(column.hidden === 2 || column.hidden === 3 ? ["generated"] : column.hidden ? ["hidden"] : []),
      ...(key ? [`fk=${key.table}.${key.to}`] : []),
    ];
    return { kind: "column", name: column.name, dataType: column.type || "untyped", traits };
  });
  for (const index of database.query<{ name: string; unique: number; origin: string }, []>(`PRAGMA index_list(${literal(item.name)})`).all()) {
    children.push({ kind: "index", name: index.name, traits: [...(index.unique ? ["unique"] : []), ...(index.origin === "c" ? [] : ["auto"])] });
  }
  return { kind: item.type, name: item.name, children };
}

export async function peekDatabase(target: DatabaseTarget, tableFocus: string | undefined, options: RenderOptions): Promise<PeekResult> {
  requireAccess(options, "metadata", "A database catalog");
  if ("file" in target) return sqliteResult(target.file, tableFocus);
  const secrets = "url" in target ? urlSecrets(target.url) : [];
  try {
    const { engine, rows } = await serverRows(target, tableFocus, secrets);
    if (tableFocus && rows.length === 0) throw new Error(`No table or view named ${tableFocus}`);
    const scheme = "url" in target ? SERVER_URL.exec(target.url)?.[1]?.toLowerCase() : undefined;
    const format = engine === "mssql" ? "sqlserver" : scheme === "mariadb" ? "mariadb" : engine;
    return { format, access: "metadata", nodes: catalogNodes(rows) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // MySQL 8 caching_sha2_password sends a full password login only over TLS.
    if (/RSA public key retrieval/.test(message)) throw new Error("Database: this MySQL login needs TLS; add ?sslmode=require to the URL");
    // The hint holds only names the caller passed, so redaction cannot blank its words.
    const hint = isConnectionFailure(error, message) ? `\n${connectionHint(target)}` : "";
    throw new Error(`Database: ${redact(message, secrets)}${hint}`);
  }
}
