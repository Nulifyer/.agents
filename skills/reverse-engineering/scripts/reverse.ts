#!/usr/bin/env bun
// Static decompilation, symbol checks, source recovery and evidence queries bounded in estimated tokens.
import { DEFAULT_OUTPUT_TOKENS } from "./lib/bound.ts";
import { resolveStrict } from "./lib/case.ts";
import { type Command, nonnegative, parse, positive, UsageError } from "./lib/cli.ts";
import { doctor, exportNative, graphBundle, referencesTo, searchBundle, showFunction } from "./lib/native.ts";
import { recoverMap } from "./lib/source-map.ts";
import { checkSymbols } from "./lib/symbols.ts";

const PROGRAM = "reverse.ts";
const DESCRIPTION = "Static decompilation, symbol checks, source recovery and evidence queries bounded in estimated tokens.";

const output = {
	kind: "value",
	parse: positive,
	default: DEFAULT_OUTPUT_TOKENS,
	metavar: "TOKENS",
	help: "output budget in estimated tokens; whole items only, and next names the selector for the rest",
} as const;

const COMMANDS: Record<string, Command> = {
	doctor: { help: "discover local analysis capabilities; no installs", positionals: [], options: { "--ghidra": { kind: "value" } } },
	decompile: {
		help: "headless Ghidra export to a hash-bound indexed bundle",
		positionals: [{ name: "artifact" }],
		options: {
			"--out": { kind: "value", required: true, help: "bundle cache root" },
			"--ghidra": { kind: "value", help: "Ghidra root or analyzeHeadless launcher" },
			"--pdb": { kind: "value", help: "explicit local native PDB; identity checked before applying" },
			"--allow-partial-symbols": { kind: "flag", help: "permit GUID-only PDB as navigation evidence" },
			"--function": { kind: "append", help: "exact function name, entry or RVA; repeat to select" },
			"--analysis-timeout": { kind: "value", parse: positive, default: 600 },
			"--function-timeout": { kind: "value", parse: positive, default: 30 },
			"--job-timeout": { kind: "value", parse: positive, default: 1800 },
		},
	},
	search: {
		help: "find function names or recovered strings",
		positionals: [{ name: "bundle" }, { name: "text" }],
		options: {
			"--kind": { kind: "value", choices: ["function", "code", "string"], default: "function" },
			"--limit": { kind: "value", parse: positive, help: "most rows to return (default all that fit -o)" },
			"--offset": { kind: "value", parse: nonnegative, default: 0 },
			"-o": output,
		},
	},
	show: {
		help: "read one function's decompiled code or native instructions",
		positionals: [{ name: "bundle" }, { name: "function", help: "exact name, entry:ADDRESS or rva:0xOFFSET" }],
		options: {
			"--representation": { kind: "value", choices: ["code", "assembly"], default: "code" },
			"--line": { kind: "value", parse: positive, default: 1 },
			"--lines": { kind: "value", parse: positive, help: "most lines to return (default all that fit -o)" },
			"-o": output,
		},
	},
	graph: {
		help: "walk static caller/callee references with call sites",
		positionals: [{ name: "bundle" }, { name: "function" }],
		options: {
			"--direction": { kind: "value", choices: ["callers", "callees"], default: "callees" },
			"--depth": { kind: "value", parse: positive, default: 2 },
			"--limit": { kind: "value", parse: positive, help: "most edges to return (default all that fit -o)" },
			"--offset": { kind: "value", parse: nonnegative, default: 0, help: "edges to skip in walk order" },
			"-o": output,
		},
	},
	refs: {
		help: "find static instruction references to an exact indexed address",
		positionals: [{ name: "bundle" }, { name: "address", help: "exact address returned by search or graph" }],
		options: {
			"--limit": { kind: "value", parse: positive, help: "most rows to return (default all that fit -o)" },
			"--offset": { kind: "value", parse: nonnegative, default: 0 },
			"-o": output,
		},
	},
	symbols: { help: "compare PE CodeView and PDB GUID plus age", positionals: [{ name: "artifact" }, { name: "pdb" }], options: {} },
	"recover-map": {
		help: "recover embedded sources from local or inline source maps",
		positionals: [{ name: "artifact" }],
		options: {
			"--map": { kind: "value" },
			"--out": { kind: "value", required: true, help: "new output directory; never overwritten" },
		},
	},
};

/** Exit 1 for a partial bundle or export, partial source recovery, or a non-exact symbol match. */
function exitCode(text: string): number {
	const result = JSON.parse(text) as Record<string, unknown>;
	return ["guid-only", "mismatch"].includes(result["match"] as string) || result["state"] === "partial" ? 1 : 0;
}

async function run(command: string, args: Record<string, unknown>): Promise<string> {
	const text = (name: string) => args[name] as string;
	const number = (name: string) => args[name] as number;
	const optional = (name: string) => args[name] as number | undefined;
	switch (command) {
		case "doctor":
			return JSON.stringify(doctor(args["--ghidra"] as string | undefined));
		case "decompile":
			return JSON.stringify(
				await exportNative({
					artifact: text("artifact"),
					out: text("--out"),
					ghidra: args["--ghidra"] as string | undefined,
					pdb: args["--pdb"] as string | undefined,
					allowPartialSymbols: args["--allow-partial-symbols"] as boolean,
					functions: args["--function"] as string[],
					analysisTimeout: number("--analysis-timeout"),
					functionTimeout: number("--function-timeout"),
					jobTimeout: number("--job-timeout"),
				}),
			);
		case "search":
			return searchBundle({
				bundle: text("bundle"),
				text: text("text"),
				kind: text("--kind") as "function" | "code" | "string",
				limit: optional("--limit"),
				offset: number("--offset"),
				maxOutput: number("-o"),
			});
		case "show":
			return showFunction({
				bundle: text("bundle"),
				function: text("function"),
				representation: text("--representation") as "code" | "assembly",
				line: number("--line"),
				lines: optional("--lines"),
				maxOutput: number("-o"),
			});
		case "graph":
			return graphBundle({
				bundle: text("bundle"),
				function: text("function"),
				direction: text("--direction") as "callers" | "callees",
				depth: number("--depth"),
				limit: optional("--limit"),
				offset: number("--offset"),
				maxOutput: number("-o"),
			});
		case "refs":
			return referencesTo({ bundle: text("bundle"), address: text("address"), limit: optional("--limit"), offset: number("--offset"), maxOutput: number("-o") });
		case "symbols":
			return JSON.stringify(checkSymbols(resolveStrict(text("artifact")), resolveStrict(text("pdb"))));
		default:
			return JSON.stringify(recoverMap({ artifact: text("artifact"), map: args["--map"] as string | undefined, out: text("--out") }));
	}
}

export async function main(argv: string[]): Promise<number> {
	let parsed: ReturnType<typeof parse>;
	try {
		parsed = parse(argv, PROGRAM, DESCRIPTION, COMMANDS);
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		console.error(`${PROGRAM}: error: ${error.message}`);
		return 2;
	}
	if ("help" in parsed) {
		console.log(parsed.help);
		return 0;
	}
	try {
		const text = await run(parsed.command, parsed.values);
		console.log(text);
		return exitCode(text);
	} catch (error) {
		console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
		return 2;
	}
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
