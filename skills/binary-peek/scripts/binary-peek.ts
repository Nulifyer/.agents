#!/usr/bin/env bun
// Identifies a binary and lists its sections, segments, symbols, imports, exports, strings, or a hex range.
import { readFile } from "node:fs/promises";
import { estimateTokens } from "../../../lib/tokens.ts";
import { detectFormat, FORMATS, type Format, hex, hexDump, identify, parse, strings } from "./lib/formats.ts";

// Output budgets are estimated tokens: a hex dump costs about twice the tokens per character of a symbol list.
const DEFAULT_OUTPUT_TOKENS = 400;
const MIN_OUTPUT_TOKENS = 50;
const MAX_OUTPUT_TOKENS = 40_000;
const MAX_HEX_BYTES = 4096;
/** Four 16-byte rows, about 270 tokens, so the default dump fits the default budget. */
const DEFAULT_HEX_BYTES = 64;
const VIEWS = ["--segments", "--symbols", "--imports", "--exports", "--strings", "--hex"] as const;
type View = "sections" | "segments" | "symbols" | "imports" | "exports" | "strings" | "hex";

const USAGE = `Usage: binary-peek <file> [view] [-m <regex>] [-o <tokens>] [--as ${FORMATS.join("|")}] [--arch <name>]
Views (default: header and sections, archive members or universal slices):
  --segments  ELF and Mach-O segments   --symbols  symbol table, or .NET types and members
  --imports   needed libraries and imported symbols
  --exports   exported symbols          --strings [-n <min>]  printable runs with offsets
  --hex <offset>[:<length>]  bytes at an offset (default ${DEFAULT_HEX_BYTES}, at most ${MAX_HEX_BYTES})
-m keeps lines matching a regex (case-insensitive). -o caps output in estimated tokens (default ${DEFAULT_OUTPUT_TOKENS}).
--arch picks a slice of a universal Mach-O file (default arm64, then x86-64, then the first).`;

type Cli = { path: string; view: View; match?: RegExp; minimum: number; maxOutput: number; format?: Format; arch?: string; hex?: { offset: number; length: number } };

function number(value: string | undefined, flag: string): number {
  const parsed = value === undefined ? Number.NaN : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${flag} needs a non-negative integer (decimal or 0x hex)`);
  return parsed;
}

function parseArgs(args: string[]): Cli | undefined {
  let path: string | undefined;
  let view: View = "sections";
  const cli: Partial<Cli> = { minimum: 5, maxOutput: DEFAULT_OUTPUT_TOKENS };
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] as string;
    if (argument === "-h" || argument === "--help") return undefined;
    if ((VIEWS as readonly string[]).includes(argument)) {
      if (view !== "sections") throw new Error("Choose one view");
      view = argument.slice(2) as View;
      if (view === "hex") {
        const [offset, length] = (args[++index] ?? "").split(":");
        cli.hex = { offset: number(offset, "--hex"), length: Math.min(length === undefined ? DEFAULT_HEX_BYTES : number(length, "--hex length"), MAX_HEX_BYTES) };
      }
    } else if (argument === "-m") cli.match = new RegExp(args[++index] ?? "", "i");
    else if (argument === "-n") cli.minimum = Math.max(2, number(args[++index], "-n"));
    else if (argument === "-o") cli.maxOutput = Math.min(Math.max(MIN_OUTPUT_TOKENS, number(args[++index], "-o")), MAX_OUTPUT_TOKENS);
    else if (argument === "--as") {
      const format = args[++index];
      if (!(FORMATS as readonly string[]).includes(format ?? "")) throw new Error(`--as takes ${FORMATS.join("|")}`);
      cli.format = format as Format;
    } else if (argument === "--arch") {
      cli.arch = args[++index];
      if (!cli.arch) throw new Error("--arch needs a slice name such as arm64 or x86-64");
    } else if (argument.startsWith("-")) throw new Error(`Unknown option ${argument}\n${USAGE}`);
    else if (!path) path = argument;
    else throw new Error(`Unexpected argument ${argument}`);
  }
  if (!path) throw new Error(USAGE);
  return { ...cli, path, view } as Cli;
}

/** Cuts text to fit a token budget, for a head line that would not fit on its own. */
function fitText(text: string, tokens: number): string {
  if (estimateTokens(text) <= tokens) return text;
  let length = text.length;
  while (length > 0 && estimateTokens(`${text.slice(0, length)}…`) > tokens) length = Math.floor(length * 0.9);
  return `${text.slice(0, length)}…`;
}

/**
 * Joins lines up to the token budget, head included, ending with a [more] line when lines were left out.
 * `more` builds that line from the index of the first line left out.
 */
function bounded(head: string | undefined, lines: Iterable<string>, maxOutput: number, match?: RegExp, more = (_index: number) => "[more]"): string {
  // Reserved for the longest [more] line, whose index is not known yet.
  const room = maxOutput - estimateTokens(`\n${more(2 ** 32)}`);
  const kept: string[] = head === undefined ? [] : [fitText(head, room)];
  let used = kept[0] === undefined ? 0 : estimateTokens(kept[0]);
  let index = 0;
  for (const line of lines) {
    if (match && !match.test(line)) {
      index++;
      continue;
    }
    const cost = estimateTokens(`\n${line}`);
    if (used + cost > room) {
      kept.push(more(index));
      break;
    }
    kept.push(line);
    used += cost;
    index++;
  }
  if (match && kept.length === (head === undefined ? 0 : 1)) kept.push("[no match]");
  return kept.join("\n") || "[none]";
}

export async function main(args = process.argv.slice(2)): Promise<string> {
  const cli = parseArgs(args);
  if (!cli) return USAGE;
  const bytes = await readFile(cli.path);
  if (cli.view === "strings") return bounded(undefined, strings(bytes, cli.minimum), cli.maxOutput, cli.match);
  if (cli.view === "hex") {
    const { offset, length } = cli.hex as { offset: number; length: number };
    if (offset >= bytes.length) throw new Error(`Offset ${offset} is past the end (${bytes.length} bytes)`);
    return bounded(undefined, hexDump(bytes, offset, length), cli.maxOutput, undefined, (row) => `[more] next: --hex ${hex(offset + row * 16)}`);
  }
  const format = cli.format ?? detectFormat(bytes);
  if (!format) {
    const kind = identify(bytes);
    if (kind === "pdf" || kind === "zip") return `${kind} bytes=${bytes.length}: not parsed. Documents belong to to-markdown; --strings and --hex still work`;
    if (kind === "sqlite") return `sqlite bytes=${bytes.length}: not parsed. Use the schema-peek skill for its tables`;
    return `${kind ?? "unknown format"} bytes=${bytes.length}: not parsed; --strings and --hex still work`;
  }
  const model = parse(bytes, format, { arch: cli.arch });
  const lines = model[cli.view];
  if (!lines) throw new Error(`--${cli.view} does not apply to ${format}`);
  const tail = model.incomplete ? "\n[incomplete]" : "";
  return bounded(model.head, lines.length ? lines : [`[no ${cli.view}]`], cli.maxOutput - estimateTokens(tail), cli.match) + tail;
}

if (import.meta.main) {
  await main().then((text) => console.log(text)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
