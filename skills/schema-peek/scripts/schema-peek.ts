#!/usr/bin/env bun
// Prints value-free structure of data files, API contracts, and databases.
import { open, stat } from "node:fs/promises";
import { peekApi } from "./adapters/api.ts";
import { peekData } from "./adapters/data.ts";
import { peekSql } from "./adapters/sql.ts";
import { type DatabaseTarget, isServerUrl, PASSWORD_QUERY_KEYS, peekDatabase } from "./adapters/database.ts";
import {
  type Access,
  DEFAULT_OUTPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
  MIN_OUTPUT_TOKENS,
  type NameDisclosure,
  type PeekResult,
  readTarget,
  type RenderOptions,
  renderPeek,
} from "./lib/core.ts";
import { parseAs, type Route, routeTarget } from "./lib/route.ts";
import { selectPath } from "./lib/select.ts";

const USAGE = `Usage: schema-peek <file|database-url-without-password> [options]
       schema-peek - <name.ext> [options]   (input on stdin)
       schema-peek --url-env VAR | --conn NAME [-s <table>]   (database server)
--as data|api|database|sql|<data format>  when the name does not tell (sql: a schema file or dump)
--url-env VAR    postgres://, mysql://, mariadb:// or sqlserver:// URL from an environment variable
--conn NAME      saved sqlgo connection (needs sqlgo)
-s <table|path>  a table or view of a database or SQL file, or the part of a file to describe: its printed names
                 joined with dots, such as orders.sku. Quote a name with a dot: "v1.2".GET
--no-header      CSV or TSV without a header row
--names show|hash|omit  --access declared|metadata|observed  -o <tokens> (default ${DEFAULT_OUTPUT_TOKENS})`;

type Cli = { target: string; virtualName?: string; as?: Route; select?: string; server?: DatabaseTarget; header: boolean; options: RenderOptions };

/**
 * True for a URL that holds a password, in the userinfo as in postgres://user:secret@host/db, or in the query as in
 * ?password=secret. The userinfo pattern also catches unencoded passwords with #, ? or / that the URL parser misreads,
 * but not host:port/path?key=a@b, whose "@" is in the query.
 */
export function hasUrlPassword(argument: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(argument)) return false;
  const userinfo = /^[a-z][a-z0-9+.-]*:\/\/[^@/?#]*:([^@]*)@/i.exec(argument);
  if (userinfo && !/^\d+(?:\/[^?#]*)?\?/.test(userinfo[1] as string)) return true;
  if (new RegExp(`[?&;](?:${PASSWORD_QUERY_KEYS.join("|")})=`, "i").test(argument)) return true;
  try {
    return new URL(argument).password !== "";
  } catch {
    return false;
  }
}

function parseArgs(args: string[]): Cli | undefined {
  // Checked before anything else, so no later error can echo the URL.
  if (args.some(hasUrlPassword)) {
    throw new Error("A URL with a password exposes it in the command line: put the URL in an environment variable and pass --url-env VAR, or use --conn NAME");
  }
  const positional: string[] = [];
  const options: RenderOptions = { maxOutput: DEFAULT_OUTPUT_TOKENS, names: "show" };
  let as: Route | undefined;
  let select: string | undefined;
  let server: DatabaseTarget | undefined;
  let header = true;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] as string;
    const value = () => {
      const next = args[++index];
      if (next === undefined) throw new Error(`${argument} needs a value`);
      return next;
    };
    if (argument === "-h" || argument === "--help") return undefined;
    else if (argument === "--as") as = parseAs(value());
    else if (argument === "-s") select = value();
    else if (argument === "--conn") server = { conn: value() };
    else if (argument === "--url-env") {
      const variable = value();
      const url = process.env[variable];
      if (!url) throw new Error(`Environment variable ${variable} is empty or unset`);
      if (!isServerUrl(url)) throw new Error(`${variable} does not hold a postgres://, mysql://, mariadb://, or sqlserver:// URL`);
      server = { url, env: variable };
    }
    else if (argument === "--no-header") header = false;
    else if (argument === "--names") {
      const names = value();
      if (!["show", "hash", "omit"].includes(names)) throw new Error("--names takes show, hash, or omit");
      options.names = names as NameDisclosure;
    } else if (argument === "--access") {
      const access = value();
      if (!["declared", "metadata", "observed"].includes(access)) throw new Error("--access takes declared, metadata, or observed");
      options.access = access as Access;
    } else if (argument === "-o") {
      const tokens = Number(value());
      if (!Number.isInteger(tokens) || tokens < MIN_OUTPUT_TOKENS || tokens > MAX_OUTPUT_TOKENS) throw new Error(`-o must be an integer in ${MIN_OUTPUT_TOKENS}-${MAX_OUTPUT_TOKENS} (estimated tokens)`);
      options.maxOutput = tokens;
    } else if (argument !== "-" && argument.startsWith("-")) throw new Error(`Unknown option ${argument}\n${USAGE}`);
    else positional.push(argument);
  }
  const [target, virtualName, extra] = positional;
  if (server) {
    if (target) throw new Error("--conn and --url-env take no file or URL argument");
    if (as && as.domain !== "database") throw new Error("--conn and --url-env read databases only");
    return { target: "", as: { domain: "database" }, select, server, header, options };
  }
  if (!target) throw new Error(USAGE);
  if (extra || (virtualName && target !== "-")) throw new Error(`Unexpected argument ${extra ?? virtualName}`);
  if (target === "-" && !virtualName) throw new Error("stdin needs a filename that names its format, such as - data.json");
  return { target, virtualName, as, select, header, options };
}

/** First 4 KB of a local file, for magic bytes and contract sniffing. Declared access reads nothing before routing. */
async function head(cli: Cli): Promise<Uint8Array | undefined> {
  if (cli.options.access === "declared" || /^https?:\/\//i.test(cli.target) || isServerUrl(cli.target)) return undefined;
  if (cli.target === "-") return (await readTarget("-", cli.virtualName)).bytes.subarray(0, 4096);
  if ((await stat(cli.target)).isDirectory()) throw new Error(`${cli.target} is a folder; schema-peek reads one file. For source trees use the code-symbol-search skill`);
  const file = await open(cli.target, "r");
  try {
    const bytes = Buffer.alloc(4096);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

export async function main(args = process.argv.slice(2)): Promise<string> {
  const cli = parseArgs(args);
  if (!cli) return USAGE;
  const name = cli.virtualName ?? cli.target;
  const route = cli.as ?? routeTarget(cli.target, name, await head(cli), cli.options.access);
  if (!cli.header && !(route.domain === "data" && [undefined, "csv", "tsv"].includes(route.format))) {
    throw new Error("--no-header applies to CSV and TSV");
  }
  let result: PeekResult;
  if (route.domain === "data") result = await peekData(cli.target, cli.virtualName, route.format, cli.header, cli.options);
  else if (route.domain === "api") result = await peekApi(cli.target, cli.virtualName, cli.options);
  else if (route.domain === "sql") result = await peekSql(cli.target, cli.virtualName, cli.select, cli.options);
  else {
    if (cli.target === "-") throw new Error("Databases cannot be read from stdin");
    const target = cli.server ?? (isServerUrl(cli.target) ? { url: cli.target } : { file: cli.target });
    result = await peekDatabase(target, cli.select, cli.options);
  }
  if (cli.select !== undefined && route.domain !== "database" && route.domain !== "sql") result = selectPath(result, cli.select, cli.options);
  return renderPeek(result, cli.options);
}

if (import.meta.main) {
  await main().then((text) => console.log(text)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
