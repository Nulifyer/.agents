#!/usr/bin/env bun
// Lists source declarations with line ranges, focuses one declaration, or finds the owners of regex matches.
import { open, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { shapeBytes, UnshapableFileError } from "./lib/file.ts";
import { detectLanguage } from "./lib/languages.ts";
import { DEFAULT_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS, MIN_OUTPUT_TOKENS, parseKinds, SHAPE_KINDS } from "./lib/outline.ts";
import { shapeTarget, type ShapeTargetOptions } from "./lib/target.ts";

const USAGE = `Usage: code-symbol-search <file|folder> [glob] [-m <regex> | -s <name> | -l <line>] [-k <kinds>] [--docs] [-p] [-o <tokens>]
       code-symbol-search - <name.ext> [options]   (source on stdin)
-m regex owners (needs ripgrep), -s one declaration by name, -l the declaration enclosing a line,
-k only these kinds in an outline or for -s, such as fn,type (kinds: ${SHAPE_KINDS.join(" ")}),
--docs first doc-comment sentence, -p parameter names, -o output budget in estimated tokens (default ${DEFAULT_OUTPUT_TOKENS}).`;

export const RIPGREP_HINT = "-m needs ripgrep (rg): install the ripgrep package, for example `pacman -S ripgrep`, `apt install ripgrep` or `brew install ripgrep`";

type Cli = ShapeTargetOptions & { path: string };

function integer(value: string | undefined, flag: string, minimum: number, maximum: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) throw new Error(`${flag} must be an integer in ${minimum}-${maximum}`);
  return parsed;
}

function parseArgs(args: string[]): Cli | undefined {
  const positional: string[] = [];
  const options: ShapeTargetOptions = {};
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] as string;
    const value = () => {
      const next = args[++index];
      if (next === undefined) throw new Error(`${argument} needs a value`);
      return next;
    };
    if (argument === "-h" || argument === "--help") return undefined;
    else if (argument === "-m") options.match = value();
    else if (argument === "-s") options.symbol = value();
    else if (argument === "-l") options.line = integer(value(), "-l", 1, Number.MAX_SAFE_INTEGER);
    else if (argument === "-o") options.maxOutput = integer(value(), "-o", MIN_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS);
    else if (argument === "-k") options.kinds = parseKinds(value());
    else if (argument === "--docs") options.docs = true;
    else if (argument === "-p") options.params = true;
    else if (argument !== "-" && argument.startsWith("-")) throw new Error(`Unknown option ${argument}\n${USAGE}`);
    else positional.push(argument);
  }
  const [path, second, extra] = positional;
  if (!path) throw new Error(USAGE);
  if (extra) throw new Error(`Unexpected argument ${extra}`);
  if (path === "-" && !second) throw new Error("stdin needs a filename for language detection, such as - main.ts");
  const focus = Number(options.symbol !== undefined) + Number(options.line !== undefined) + Number(options.match !== undefined);
  if (focus > 1) throw new Error("Use only one of -m, -s, or -l");
  if (options.kinds && (options.match !== undefined || options.line !== undefined)) {
    throw new Error("-k filters an outline or -s. Drop -k, or drop -m or -l");
  }
  return { ...options, path, glob: second };
}

/** Names the skill that reads a file this one cannot. */
export function pointerFor(name: string, header: Uint8Array): string {
  const extension = extname(name).toLowerCase();
  const magic = Buffer.from(header.subarray(0, 8)).toString("latin1");
  if (["MZ", "\x7fELF", "\0asm", "!<arch>"].some((prefix) => magic.startsWith(prefix)) || [".o", ".obj", ".so", ".dll", ".exe", ".a", ".lib", ".wasm"].includes(extension)) {
    return "binary file: use the binary-peek skill";
  }
  if (magic.startsWith("%PDF") || [".pdf", ".docx", ".doc", ".pptx", ".ppt", ".xls", ".odt", ".odp", ".ods", ".epub", ".rtf", ".eml", ".msg"].includes(extension)) {
    return "document: use the to-markdown skill (--contents lists its outline)";
  }
  if ([".csv", ".tsv", ".jsonl", ".ndjson", ".xml", ".xlsx", ".parquet", ".sqlite", ".sqlite3", ".db", ".sql", ".ddl", ".graphql", ".gql", ".proto"].includes(extension) || basename(name).startsWith(".env") || magic.startsWith("PAR1")) {
    return "data, contract, SQL schema or database: use the schema-peek skill";
  }
  if ([".md", ".mdx", ".markdown"].includes(extension)) return `Markdown: list headings with rg -n '^#{1,6} ' ${basename(name)}`;
  if ([".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tif", ".tiff", ".webp", ".heic"].includes(extension)) {
    return "image, not source code. If it is a document scan, use the to-markdown skill";
  }
  if ([".mp3", ".wav", ".m4a", ".flac", ".ogg", ".opus", ".mp4", ".mkv", ".mov", ".webm", ".avi"].includes(extension)) {
    return "recording, not source code: use the to-markdown skill to transcribe it";
  }
  if (header.subarray(0, 4096).includes(0)) return "binary file, not source code: use the binary-peek skill";
  return "not source code in a supported language. Search it with rg instead";
}

/** Names the skill or step for a file that looked like source but is not text. */
function unshapablePointer(reason: string): string {
  if (reason === "binary") return "binary file, not source code: use the binary-peek skill";
  if (["gzip", "zip", "xz", "bzip2", "zstd"].includes(reason)) {
    return `${reason}-compressed, not source code: extract it, then run on the extracted files`;
  }
  return reason;
}

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Turns a file-system error on the target into what failed and what to try next. */
function targetError(error: unknown, path: string): unknown {
  const code = errorCode(error);
  if (code === "ENOENT") return new Error(`${path}: no such file or folder. Check the path; a relative path starts at ${process.cwd()}`);
  if (code === "EACCES" || code === "EPERM") return new Error(`${path}: permission denied. Check its permissions or pick a readable path`);
  if (code === "ENOTDIR") return new Error(`${path}: a part of the path is not a folder. Check the path`);
  if (error instanceof UnshapableFileError) return new Error(`${path}: ${unshapablePointer(error.reason)}`);
  return error;
}

async function head(path: string): Promise<Uint8Array> {
  const file = await open(path, "r");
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
  const { path, ...options } = cli;
  if (options.match !== undefined && !Bun.which("rg")) throw new Error(RIPGREP_HINT);
  if (path === "-") {
    const name = options.glob as string;
    const bytes = Buffer.from(await Bun.stdin.arrayBuffer());
    if (!detectLanguage(name, bytes.subarray(0, 4096).toString("utf8"))) throw new Error(`${name}: ${pointerFor(name, bytes)}`);
    const { symbol, line, match, maxOutput, docs, params, kinds } = options;
    try {
      return (await shapeBytes(name, bytes, { symbol, line, match, maxOutput, docs, params, kinds })).text;
    } catch (error) {
      throw error instanceof UnshapableFileError ? new Error(`${name}: ${unshapablePointer(error.reason)}`) : error;
    }
  }
  const absolute = resolve(process.cwd(), path);
  try {
    if ((await stat(absolute)).isFile()) {
      const header = await head(absolute);
      if (!detectLanguage(absolute, Buffer.from(header).toString("utf8"))) throw new Error(`${basename(path)}: ${pointerFor(absolute, header)}`);
    }
    return (await shapeTarget(absolute, options, undefined, path)).text;
  } catch (error) {
    throw targetError(error, path);
  }
}

if (import.meta.main) {
  await main().then((text) => console.log(text)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
