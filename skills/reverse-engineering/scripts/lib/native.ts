// Local Ghidra export and indexed reads bounded in estimated tokens. No target execution.
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join, relative } from "node:path";
import { estimateTokens } from "../../../../lib/tokens.ts";
import { fitJson, itemCost, nextMarker } from "./bound.ts";
import { fingerprint, get, isObject, type Json, type JsonObject, resolveLoose, resolveStrict } from "./case.ts";
import { checkSymbols } from "./symbols.ts";

/** The skill's scripts folder, whose code and Ghidra scripts are part of each bundle's identity. */
const SCRIPTS = dirname(import.meta.dir);
const OUTPUTS = ["functions.jsonl", "references.jsonl", "strings.jsonl", "summary.json", "index.sqlite", "headless.log"];

type Ghidra = { launcher: string; root: string; version: string };

function executableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

export function ghidraLocation(explicit?: string): Ghidra | null {
	const candidates: string[] = [];
	const home = process.env["RE_GHIDRA_HOME"];
	if (explicit) candidates.push(explicit);
	else if (home) candidates.push(home);
	else {
		const found = Bun.which("analyzeHeadless");
		if (found) candidates.push(found);
		candidates.push("/opt/ghidra", "/usr/share/ghidra");
	}
	for (const candidate of candidates) {
		let launcher = isDirectory(candidate) ? join(candidate, "support/analyzeHeadless") : candidate;
		if (!executableFile(launcher)) continue;
		launcher = resolveStrict(launcher);
		const root = dirname(dirname(launcher));
		const properties = join(root, "Ghidra/application.properties");
		if (!existsSync(properties) || !statSync(properties).isFile()) continue;
		const line = readFileSync(properties, "utf8")
			.split(/\r\n|\r|\n/)
			.find((text) => text.startsWith("application.version="));
		return { launcher, root, version: line === undefined ? "unknown" : line.slice(line.indexOf("=") + 1) };
	}
	return null;
}

export function doctor(explicit?: string): JsonObject {
	const commands = ["java", "llvm-readobj", "llvm-pdbutil", "objdump", "readelf", "ilspycmd", "jadx", "wasm2wat", "r2"];
	return {
		ghidra: ghidraLocation(explicit),
		commands: Object.fromEntries(commands.map((name) => [name, Bun.which(name)])),
		bundled: ["ghidra-export", "bundle-search", "function-read", "call-graph", "pe-pdb-check", "source-map-recovery"],
		limit: "Discovery does not install tools or certify their versions/formats; optional tools are not all wrapped.",
	};
}

function writeJson(path: string, value: Json): void {
	const temporary = `${path}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	renameSync(temporary, path);
}

/** JSON with object keys sorted at every level, for identity hashes and comparisons. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isObject(value)) {
		const keys = Object.keys(value).sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** Line feed, vertical tab, form feed, carriage return, file, group and record separators, next line, line and paragraph separators. */
const LINE_BREAKS = new Set([0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029]);

/** Splits at every Unicode line boundary, with no empty line after a final break. */
export function splitLines(text: string): string[] {
	const lines: string[] = [];
	let start = 0;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (!LINE_BREAKS.has(code)) continue;
		lines.push(text.slice(start, index));
		if (code === 13 && text.charCodeAt(index + 1) === 10) index++;
		start = index + 1;
	}
	if (start < text.length) lines.push(text.slice(start));
	return lines;
}

/** Each nonempty line of a JSON Lines file, parsed. A blank line is an error, as it is to a JSON parser. */
function* jsonLines(path: string): Generator<JsonObject> {
	const lines = readFileSync(path, "utf8").split("\n");
	if (lines.at(-1) === "") lines.pop();
	for (const line of lines) yield JSON.parse(line) as JsonObject;
}

function field(row: JsonObject, key: string): string | number | null {
	if (!Object.hasOwn(row, key)) throw new Error(`index row has no ${key}`);
	const value = row[key];
	if (typeof value === "boolean") return Number(value);
	if (typeof value === "object" && value !== null) throw new Error(`index row ${key} is not a scalar`);
	return value as string | number | null;
}

function buildIndex(bundle: string): void {
	const database = new Database(join(bundle, "index.sqlite"), { create: true });
	try {
		database.exec(`
			CREATE TABLE functions(entry TEXT PRIMARY KEY, rva TEXT, name TEXT, signature TEXT,
				symbol_source TEXT, signature_source TEXT, external INTEGER, thunk INTEGER,
				body_bytes INTEGER, status TEXT, error TEXT, code TEXT, assembly TEXT);
			CREATE INDEX function_names ON functions(name);
			CREATE INDEX function_rvas ON functions(rva);
			CREATE TABLE refs(caller TEXT, site TEXT, target TEXT, callee TEXT, target_name TEXT,
				kind TEXT, is_call INTEGER);
			CREATE INDEX ref_callers ON refs(caller);
			CREATE INDEX ref_callees ON refs(callee);
			CREATE INDEX ref_targets ON refs(target);
			CREATE TABLE strings(address TEXT PRIMARY KEY, value TEXT);
		`);
		const functionKeys = ["entry", "rva", "name", "signature", "symbol_source", "signature_source", "external", "thunk", "body_bytes", "status", "error", "code", "assembly"];
		const refKeys = ["caller", "site", "target", "callee", "target_name", "kind", "is_call"];
		const insertFunction = database.prepare("INSERT INTO functions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
		const insertRef = database.prepare("INSERT INTO refs VALUES (?,?,?,?,?,?,?)");
		const insertString = database.prepare("INSERT INTO strings VALUES (?,?)");
		database.transaction(() => {
			for (const row of jsonLines(join(bundle, "functions.jsonl"))) insertFunction.run(...functionKeys.map((key) => field(row, key)));
			for (const row of jsonLines(join(bundle, "references.jsonl"))) insertRef.run(...refKeys.map((key) => field(row, key)));
			for (const row of jsonLines(join(bundle, "strings.jsonl"))) insertString.run(field(row, "address"), field(row, "value"));
		})();
	} finally {
		database.close();
	}
}

/** Every script file under the skill's scripts folder, keyed by its path there, with its SHA-256. */
function scriptIdentities(): Record<string, string> {
	const files: string[] = [];
	const walk = (folder: string) => {
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.name.endsWith(".ts") || (entry.name.endsWith(".java") && relative(SCRIPTS, folder) === "ghidra")) files.push(path);
		}
	};
	walk(SCRIPTS);
	return Object.fromEntries(files.map((path) => [relative(SCRIPTS, path), fingerprint(path)]).sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1)));
}

export type DecompileOptions = {
	artifact: string;
	out: string;
	ghidra?: string;
	pdb?: string;
	allowPartialSymbols: boolean;
	functions: string[];
	analysisTimeout: number;
	functionTimeout: number;
	jobTimeout: number;
};

function utcNow(): string {
	return new Date().toISOString().replace(/\.\d+Z$/, "Z");
}

/** Runs the Ghidra launcher in its own process group. The group is stopped at the job timeout or on Ctrl-C. */
function runGhidra(command: string[], cwd: string, env: Record<string, string | undefined>, log: string, timeoutSeconds: number, bundle: string): Promise<number> {
	const descriptor = openSync(log, "w");
	return new Promise<number>((resolve, reject) => {
		const [launcher, ...rest] = command as [string, ...string[]];
		const child = spawn(launcher, rest, { cwd, env, detached: true, stdio: ["ignore", descriptor, descriptor] });
		let stopping = false;
		const signalGroup = (signal: NodeJS.Signals) => {
			try {
				if (child.pid) process.kill(-child.pid, signal);
			} catch {
				// The group has already exited.
			}
		};
		const stop = () => {
			if (stopping) return;
			stopping = true;
			signalGroup("SIGTERM");
			const kill = setTimeout(() => signalGroup("SIGKILL"), 5000);
			child.once("exit", () => {
				clearTimeout(kill);
				reject(new Error(`Ghidra job stopped; incomplete output retained in ${bundle}`));
			});
		};
		const timer = setTimeout(stop, timeoutSeconds * 1000);
		process.once("SIGINT", stop);
		let finished = false;
		const finish = () => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			process.off("SIGINT", stop);
			closeSync(descriptor);
		};
		child.once("error", (error) => {
			finish();
			reject(error);
		});
		child.once("exit", (code, signal) => {
			finish();
			if (!stopping) resolve(code ?? -(signal ? (osConstants.signals[signal] ?? 0) : 0));
		});
	});
}

export async function exportNative(options: DecompileOptions): Promise<JsonObject> {
	if (process.platform === "win32") throw new Error("Ghidra runner currently requires a POSIX host for process-group timeout cleanup");
	const ghidra = ghidraLocation(options.ghidra);
	if (!ghidra) throw new Error("Ghidra headless launcher unavailable; set --ghidra ROOT or RE_GHIDRA_HOME");
	const original = resolveStrict(options.artifact);
	const identity: JsonObject = {
		artifact_sha256: fingerprint(original),
		ghidra,
		scripts: scriptIdentities(),
		targets: [...new Set(options.functions)].sort(),
		analysis_timeout: options.analysisTimeout,
		function_timeout: options.functionTimeout,
		job_timeout: options.jobTimeout,
	};
	let symbolRecord: JsonObject | undefined;
	if (options.pdb) {
		symbolRecord = checkSymbols(original, resolveStrict(options.pdb));
		if (symbolRecord["match"] !== "exact" && !(options.allowPartialSymbols && symbolRecord["match"] === "guid-only")) {
			throw new Error(`PDB identity not accepted: ${JSON.stringify(symbolRecord)}`);
		}
		identity["pdb"] = symbolRecord;
	} else if (options.allowPartialSymbols) throw new Error("--allow-partial-symbols requires --pdb");
	const cacheKey = createHash("sha256").update(canonical(identity)).digest("hex");
	mkdirSync(options.out, { recursive: true });
	const bundle = join(resolveStrict(options.out), cacheKey.slice(0, 24));
	if (existsSync(bundle)) {
		const manifest = verifyBundle(bundle);
		if (canonical(manifest["identity"]) !== canonical(identity)) throw new Error("cache identity differs; use another output root");
		return { bundle, reused: true, state: manifest["state"] as Json, summary: manifest["summary"] as Json };
	}
	mkdirSync(bundle);
	const manifest: JsonObject = {
		version: 1,
		state: "running",
		identity,
		artifact_path: original,
		target_execution: false,
		symbol_policy: "explicit local PDB only; automatic PDB lookup disabled",
		started_utc: utcNow(),
	};
	const manifestPath = join(bundle, "manifest.json");
	writeJson(manifestPath, manifest);
	try {
		const project = mkdtempSync(join(bundle, "project-"));
		try {
			const snapshot = join(project, "artifact.bin");
			copyFileSync(original, snapshot);
			if (fingerprint(snapshot) !== identity["artifact_sha256"]) throw new Error("original changed while creating analysis snapshot");
			let localPdb = "none";
			if (options.pdb && symbolRecord) {
				const copiedPdb = join(project, "symbols.pdb");
				copyFileSync(options.pdb, copiedPdb);
				if (fingerprint(copiedPdb) !== symbolRecord["pdb_sha256"]) throw new Error("PDB changed while creating analysis snapshot");
				localPdb = copiedPdb;
			}
			const targets = join(project, "targets.json");
			writeFileSync(targets, JSON.stringify(identity["targets"]), "utf8");
			const command = [
				ghidra.launcher,
				project,
				"analysis",
				"-import",
				snapshot,
				"-log",
				join(project, "application.log"),
				"-scriptlog",
				join(project, "script.log"),
				"-scriptPath",
				join(SCRIPTS, "ghidra"),
				"-preScript",
				"REConfigure.java",
				localPdb,
				"-analysisTimeoutPerFile",
				String(options.analysisTimeout),
				"-max-cpu",
				"2",
				"-postScript",
				"REExport.java",
				bundle,
				String(options.functionTimeout),
				targets,
				"-deleteProject",
			];
			manifest["command"] = command;
			const environment = { ...process.env, XDG_CONFIG_HOME: join(project, "config"), XDG_CACHE_HOME: join(project, "cache") };
			manifest["runtime_defaults"] = { XDG_CONFIG_HOME: environment.XDG_CONFIG_HOME, XDG_CACHE_HOME: environment.XDG_CACHE_HOME };
			writeJson(manifestPath, manifest);
			const code = await runGhidra(command, project, environment, join(bundle, "headless.log"), options.jobTimeout, bundle);
			manifest["exit_code"] = code;
			if (code !== 0 || !existsSync(join(bundle, "summary.json"))) {
				throw new Error(`Ghidra failed or exporter did not complete; inspect ${join(bundle, "headless.log")}`);
			}
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
		if (fingerprint(original) !== identity["artifact_sha256"]) throw new Error("original changed during analysis");
		if (options.pdb && symbolRecord && fingerprint(options.pdb) !== symbolRecord["pdb_sha256"]) throw new Error("PDB changed during analysis");
		const summary = JSON.parse(readFileSync(join(bundle, "summary.json"), "utf8")) as Record<string, number | boolean>;
		if (!summary["export_completed"] || summary["internal_functions"] === 0) throw new Error("export incomplete or no functions discovered");
		if (summary["internal_functions"] !== (summary["decompiled"] as number) + (summary["failed"] as number) + (summary["not_selected"] as number)) {
			throw new Error("export counts inconsistent");
		}
		if ((identity["targets"] as string[]).length && (summary["decompiled"] as number) + (summary["failed"] as number) === 0) {
			throw new Error("none of the selected functions matched");
		}
		buildIndex(bundle);
		manifest["summary"] = summary;
		const diagnostics = splitLines(readFileSync(join(bundle, "headless.log"), "utf8")).filter(
			(line) => line.includes("WARN ") || line.includes("ERROR ") || line.includes("Could not apply"),
		);
		manifest["diagnostics"] = { count: diagnostics.length, first_100: diagnostics.slice(0, 100) };
		manifest["state"] = summary["failed"] || summary["analysis_timed_out"] ? "partial" : "complete";
		manifest["outputs"] = Object.fromEntries(OUTPUTS.map((name) => [name, fingerprint(join(bundle, name))]));
		writeJson(manifestPath, manifest);
		return { bundle, reused: false, state: manifest["state"], summary };
	} catch (error) {
		manifest["state"] = "failed";
		manifest["error"] = error instanceof Error ? error.message : String(error);
		writeJson(manifestPath, manifest);
		throw error;
	}
}

function verifyBundle(bundle: string): JsonObject {
	const manifest = JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")) as JsonObject;
	if (manifest["version"] !== 1 || !["complete", "partial"].includes(manifest["state"] as string)) {
		throw new Error("bundle is incomplete; use a new output root after inspecting its failure");
	}
	const expected = get(manifest, "outputs", {});
	const names = isObject(expected) ? Object.keys(expected) : [];
	if (names.length !== OUTPUTS.length || !OUTPUTS.every((name) => names.includes(name))) {
		throw new Error("bundle output identities are incomplete or unexpected");
	}
	for (const [name, checksum] of Object.entries(expected as JsonObject)) {
		if (fingerprint(join(bundle, name)) !== checksum) throw new Error(`changed bundle output: ${name}`);
	}
	return manifest;
}

type Row = Record<string, string | number | null>;

function openIndex(bundle: string): { database: Database; manifest: JsonObject } {
	const manifest = verifyBundle(bundle);
	return { database: new Database(resolveLoose(join(bundle, "index.sqlite")), { readonly: true }), manifest };
}

function artifactHash(manifest: JsonObject): Json {
	return (manifest["identity"] as JsonObject)["artifact_sha256"] as Json;
}

function symbolMatch(manifest: JsonObject): Json {
	const pdb = get(manifest["identity"] as JsonObject, "pdb", {});
	return isObject(pdb) ? get(pdb, "match", "not_supplied") : "not_supplied";
}

function chooseFunction(database: Database, selector: string): Row {
	let rows: Row[];
	if (selector.startsWith("rva:")) {
		const digits = selector.slice(4).trim().replace(/^0x/i, "").replaceAll("_", "");
		if (!/^[0-9a-f]+$/i.test(digits)) throw new Error(`rva selector needs a hexadecimal offset, not '${selector.slice(4)}'`);
		rows = database.query("SELECT * FROM functions WHERE rva=?").all(`0x${BigInt(`0x${digits}`).toString(16)}`) as Row[];
	} else if (selector.startsWith("entry:")) rows = database.query("SELECT * FROM functions WHERE lower(entry)=lower(?)").all(selector.slice(6)) as Row[];
	else rows = database.query("SELECT * FROM functions WHERE name=?").all(selector) as Row[];
	if (rows.length !== 1) throw new Error(`function selector matched ${rows.length} rows; search first and use entry:ADDRESS`);
	return rows[0] as Row;
}

export type SearchOptions = { bundle: string; text: string; kind: "function" | "code" | "string"; limit?: number; offset: number; maxOutput: number };

export function searchBundle(options: SearchOptions): string {
	const { database, manifest } = openIndex(options.bundle);
	try {
		const needle = options.text.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
		let query: string;
		if (options.kind === "string") query = "SELECT address, value FROM strings WHERE value LIKE ? ESCAPE '\\' ORDER BY address";
		else if (options.kind === "code") {
			query =
				"SELECT entry,rva,name,status,substr(code,max(1,instr(lower(code),lower(?))-120),360) AS snippet FROM functions WHERE code LIKE ? ESCAPE '\\' ORDER BY entry";
		} else query = "SELECT entry,rva,name,signature,status,error FROM functions WHERE name LIKE ? ESCAPE '\\' ORDER BY entry";
		const params = options.kind === "code" ? [options.text, `%${needle}%`] : [`%${needle}%`];
		const total = (database.query(`SELECT count(*) AS total FROM (${query})`).get(...params) as { total: number }).total;
		const rows = database.query(`${query} LIMIT ? OFFSET ?`).iterate(...params, options.limit ?? -1, options.offset) as Iterable<Row>;
		return fitJson(rows, options.maxOutput, itemCost, (kept, _cut, needed) => {
			const more = options.offset + kept.length < total;
			return {
				state: manifest["state"],
				artifact_sha256: artifactHash(manifest),
				total_matches: total,
				offset: options.offset,
				symbol_match: symbolMatch(manifest),
				rows: kept,
				more,
				...(more ? { next: nextMarker(`--offset ${options.offset + kept.length}`, needed) } : {}),
			};
		});
	} finally {
		database.close();
	}
}

export type ShowOptions = { bundle: string; function: string; representation: "code" | "assembly"; line: number; lines?: number; maxOutput: number };

export function showFunction(options: ShowOptions): string {
	const { database, manifest } = openIndex(options.bundle);
	try {
		const { code, assembly, ...function_ } = chooseFunction(database, options.function);
		const lines = splitLines(String((options.representation === "code" ? code : assembly) ?? ""));
		const start = options.line - 1;
		const window = lines.slice(start, options.lines === undefined ? undefined : start + options.lines);
		return fitJson(
			window,
			options.maxOutput,
			(line) => estimateTokens(JSON.stringify(line)),
			(kept, cut, needed) => {
				const more = start + kept.length < lines.length;
				return {
					...function_,
					state: manifest["state"],
					artifact_sha256: artifactHash(manifest),
					representation: options.representation,
					symbol_match: symbolMatch(manifest),
					start_line: options.line,
					total_lines: lines.length,
					text: kept.join("\n"),
					more,
					limit: "Recovered code is derived; native instructions remain the cross-check.",
					...(cut ? { text_truncated: true } : {}),
					...(more ? { next: nextMarker(`--line ${options.line + kept.length}`, needed) } : {}),
				};
			},
		);
	} finally {
		database.close();
	}
}

export type RefsOptions = { bundle: string; address: string; limit?: number; offset: number; maxOutput: number };

export function referencesTo(options: RefsOptions): string {
	const { database, manifest } = openIndex(options.bundle);
	try {
		const total = (database.query("SELECT count(*) AS total FROM refs WHERE target=?").get(options.address) as { total: number }).total;
		const rows = database
			.query("SELECT refs.*,functions.name AS caller_name FROM refs LEFT JOIN functions ON functions.entry=refs.caller WHERE target=? ORDER BY site LIMIT ? OFFSET ?")
			.iterate(options.address, options.limit ?? -1, options.offset) as Iterable<Row>;
		return fitJson(rows, options.maxOutput, itemCost, (kept, _cut, needed) => {
			const more = options.offset + kept.length < total;
			return {
				state: manifest["state"],
				artifact_sha256: artifactHash(manifest),
				target: options.address,
				total_matches: total,
				rows: kept,
				offset: options.offset,
				more,
				limit: "Recorded static instruction references; indirect and dynamically computed accesses can be absent.",
				...(more ? { next: nextMarker(`--offset ${options.offset + kept.length}`, needed) } : {}),
			};
		});
	} finally {
		database.close();
	}
}

export type GraphOptions = { bundle: string; function: string; direction: "callers" | "callees"; depth: number; limit?: number; offset: number; maxOutput: number };

/** Call edges in breadth-first order from the root, each function expanded once, up to `depth` levels. */
function* callEdges(database: Database, root: string, direction: "callers" | "callees", depth: number): Generator<Row> {
	const column = direction === "callees" ? "caller" : "callee";
	const query = database.query(
		`SELECT refs.*,f.name AS caller_name,g.name AS callee_name FROM refs LEFT JOIN functions f ON f.entry=refs.caller LEFT JOIN functions g ON g.entry=refs.callee WHERE refs.${column}=? AND is_call=1 ORDER BY site`,
	);
	let frontier = [root];
	const seen = new Set(frontier);
	for (let level = 1; level <= depth && frontier.length; level++) {
		const nextFrontier: string[] = [];
		for (const entry of frontier) {
			for (const row of query.all(entry) as Row[]) {
				const edge: Row = { ...row, depth: level };
				const other = direction === "callees" ? edge["callee"] : edge["caller"];
				if (other && !seen.has(other as string)) {
					seen.add(other as string);
					nextFrontier.push(other as string);
				}
				yield edge;
			}
		}
		frontier = nextFrontier;
	}
}

export function graphBundle(options: GraphOptions): string {
	const { database, manifest } = openIndex(options.bundle);
	try {
		const root = chooseFunction(database, options.function)["entry"] as string;
		const edges = callEdges(database, root, options.direction, options.depth);
		for (let skipped = 0; skipped < options.offset && !edges.next().done; skipped++);
		let taken = 0;
		let limitReached = false;
		const window = (function* () {
			for (const edge of edges) {
				if (options.limit !== undefined && taken >= options.limit) {
					limitReached = true;
					return;
				}
				taken++;
				yield edge;
			}
		})();
		return fitJson(window, options.maxOutput, itemCost, (kept, cut, needed) => {
			// When the budget did not cut the list, the window was read to its end, so limitReached is settled.
			const truncated = cut || limitReached;
			return {
				state: manifest["state"],
				artifact_sha256: artifactHash(manifest),
				root,
				direction: options.direction,
				depth: options.depth,
				offset: options.offset,
				edges: kept,
				truncated,
				limit: "Static call references only; indirect dispatch and runtime reachability can be incomplete.",
				...(truncated ? { next: nextMarker(`--offset ${options.offset + kept.length}`, needed) } : {}),
			};
		});
	} finally {
		database.close();
	}
}
