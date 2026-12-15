// sqlgo process boundary: spawn, exit-code mapping, connection lookup. Never prints credentials.
import type { LiveDialect } from "./types.ts";

export class SqlgoError extends Error {}

export interface SqlgoResult { code: number; stdout: string; stderr: string }

/** SQLGO_BIN overrides the executable (tests use a fake). */
export function sqlgoCommand(): string[] {
  const bin = process.env.SQLGO_BIN;
  if (!bin) return ["sqlgo"];
  return /\.(ts|js)$/i.test(bin) ? [process.execPath, bin] : [bin];
}

export async function runSqlgo(args: string[], stdin?: string): Promise<SqlgoResult> {
  let proc: Bun.Subprocess<"ignore" | Blob, "pipe", "pipe">;
  try {
    proc = Bun.spawn([...sqlgoCommand(), ...args], {
      env: { ...process.env },
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    throw new SqlgoError("sqlgo was not found on PATH. Install sqlgo, or write a schema@1 file and pass --source <schema.json> (see references/sources.md).");
  }
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

/** A saved connection by name, or a SQLite file opened read-only. No other DSN is accepted, so credentials never reach a command line. */
export type Target = { connection: string } | { file: string };

export function targetArgs(target: Target): string[] {
  if ("connection" in target) return ["-c", target.connection];
  // sqlgo cuts the path at ? and # and decodes % twice, even when they are escaped, so it would open or create another file.
  if (/[?#%]/.test(target.file)) throw new SqlgoError(`sqlgo cannot open a SQLite path that contains ?, # or %: ${target.file}. Use a copy under another name`);
  return ["--dsn", `sqlite:///${encodeURI(target.file.replaceAll("\\", "/"))}?mode=ro`];
}

async function execLines(target: Target, sql: string, maxRows: number, timeout: string): Promise<string[]> {
  const result = await runSqlgo(["exec", ...targetArgs(target), "-f", "-", "--format", "jsonl", "--max-rows", String(maxRows), "--timeout", timeout], sql);
  const message = result.stderr.trim().replace(/^sqlgo:\s*/, "");
  if (result.code === 3) throw new SqlgoError(`sqlgo database error: ${message || "no message"}`);
  if (result.code === 5) throw new SqlgoError(`sqlgo stopped at an unexpected row cap of ${maxRows}; the catalog query returned more rows than expected`);
  if (result.code !== 0) throw new SqlgoError(`sqlgo exited ${result.code}: ${message || "no message"}`);
  return result.stdout.split(/\r?\n/).filter((line) => line.trim());
}

/** Column values as sqlgo prints them: text, with NULL as "". */
export type Row = {
  [K in "database_name" | "server_version" | "default_schema" | "schema_name" | "object_name" | "kind" | "comment" | "column_name" | "data_type" | "nullable" | "is_identity" | "default_value"
    | "key_name" | "is_primary" | "ref_schema" | "ref_table" | "ref_column" | "module_name" | "module_type" | "definition"]?: string;
};

/** Runs one catalog query and returns its rows. */
export async function execRows(target: Target, sql: string, timeout = "60s"): Promise<Row[]> {
  const lines = await execLines(target, sql, 1_000_000, timeout);
  try {
    return lines.map((line) => Object.fromEntries(Object.entries(JSON.parse(line) as object).map(([k, v]) => [k, v === null ? "" : String(v)])) as Row);
  } catch {
    throw new SqlgoError("sqlgo output is not JSON lines");
  }
}

/** Runs one SQL batch that must return exactly one row with a `doc` JSON column. */
export async function execDocument(target: Target, sql: string, timeout = "60s"): Promise<unknown> {
  const lines = await execLines(target, sql, 2, timeout);
  const [line, ...more] = lines;
  if (line === undefined || more.length) throw new SqlgoError(`catalog query returned ${lines.length} rows; expected exactly 1`);
  let row: { doc?: unknown };
  try {
    row = JSON.parse(line);
  } catch {
    throw new SqlgoError("sqlgo output is not JSON lines");
  }
  const keys = Object.keys(row);
  if (keys.length !== 1 || keys[0] !== "doc" || typeof row.doc !== "string") throw new SqlgoError("catalog query must return one column named doc");
  try {
    return JSON.parse(row.doc);
  } catch {
    throw new SqlgoError("doc column is not valid JSON");
  }
}

/** `host` carries the port when it is not the engine's default, so two servers on one machine stay apart. */
export interface SavedConnection { name: string; driver: string; host: string; database: string }

const DEFAULT_PORT: Record<LiveDialect, string> = { mssql: "1433", postgres: "5432", mysql: "3306", sqlite: "" };

const driverDialect: Record<string, LiveDialect> = {
  mssql: "mssql", sqlserver: "mssql", azuresql: "mssql",
  postgres: "postgres", postgresql: "postgres", supabase: "postgres", neon: "postgres", timescaledb: "postgres", cockroachdb: "postgres", yugabytedb: "postgres",
  mysql: "mysql", mariadb: "mysql",
  sqlite: "sqlite",
};

/** Saved connections without user or secret fields. */
export async function listConnections(): Promise<SavedConnection[]> {
  const result = await runSqlgo(["conns", "list", "--format", "jsonl"]);
  if (result.code !== 0) throw new SqlgoError(`sqlgo conns list exited ${result.code}: ${result.stderr.trim()}`);
  return result.stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    const row = JSON.parse(line) as { name?: unknown; driver?: unknown; host?: unknown; port?: unknown; database?: unknown };
    const driver = String(row.driver ?? ""), host = String(row.host ?? ""), port = String(row.port ?? ""), dialect = connectionDialect(driver);
    return { name: String(row.name ?? ""), driver, host: host && port && port !== "0" && dialect && port !== DEFAULT_PORT[dialect] ? `${host}:${port}` : host, database: String(row.database ?? "") };
  });
}

export function connectionDialect(driver: string): LiveDialect | undefined {
  return driverDialect[driver.toLowerCase()];
}

/** Last path segment of a Windows or POSIX path. */
export const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** Picks the saved connection for a server and database. Returns a name or throws with guidance. */
export function pickConnection(connections: SavedConnection[], dialect: LiveDialect, server: string | null, database: string): SavedConnection {
  if (dialect === "sqlite") {
    const files = connections.filter((c) => connectionDialect(c.driver) === "sqlite" && fileName(c.database).toLowerCase() === database.toLowerCase());
    const [file, ...more] = files;
    if (file && !more.length) return file;
    throw new SqlgoError(`${files.length ? "several saved sqlgo connections open" : "no saved sqlgo connection opens"} a SQLite file named ${database}; pass --database <file> or --conn <name>`);
  }
  const sameHost = connections.filter((c) => connectionDialect(c.driver) === dialect && c.host.toLowerCase() === (server ?? "").toLowerCase());
  const exact = sameHost.filter((c) => c.database.toLowerCase() === database.toLowerCase());
  // A PostgreSQL connection is bound to its database; the others can read any database on the server.
  const open = dialect === "postgres" ? [] : sameHost.filter((c) => !c.database);
  const candidates = exact.length ? exact : open;
  const [candidate, ...more] = candidates;
  if (candidate && !more.length) return candidate;
  if (more.length) throw new SqlgoError(`several saved sqlgo connections match ${server}/${database}: ${candidates.map((c) => c.name).join(", ")}; pass --conn <name>`);
  throw new SqlgoError(`no saved sqlgo connection matches server ${server} and database ${database}; pass --conn <name> or --source <schema.json>`);
}

export function findConnection(connections: SavedConnection[], name: string): SavedConnection {
  const found = connections.find((c) => c.name === name) ?? connections.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new SqlgoError(`no saved sqlgo connection named ${name}; run \`sqlgo conns list\``);
  return found;
}
