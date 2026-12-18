// Evidence identity records: hashing, writing and rechecking a case. Never executes the recorded artifacts.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

export const MODES = ["analysis", "source-recovery", "matching", "patching", "rebuild"] as const;
export const ROLES = [
	"artifact",
	"symbols",
	"specification",
	"source",
	"trace",
	"fixture",
	"reference-result",
	"candidate-result",
	"build-receipt",
	"comparator",
	"protected",
] as const;
const PROVENANCE = ["declared", "observed", "derived", "inferred", "verified"];

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** SHA-256 of a file's bytes, read in 1 MiB chunks. */
export function fingerprint(path: string): string {
	const digest = createHash("sha256");
	const descriptor = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		for (let read = readSync(descriptor, buffer); read > 0; read = readSync(descriptor, buffer)) digest.update(buffer.subarray(0, read));
	} finally {
		closeSync(descriptor);
	}
	return digest.digest("hex");
}

/** A key's value, or the fallback when the key is absent. A present null stays null. */
export function get(object: JsonObject, key: string, fallback: Json): Json {
	return Object.hasOwn(object, key) ? (object[key] as Json) : fallback;
}

export function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Truth as a JSON value's emptiness: null, false, 0, "", [] and {} are false. */
export function truthy(value: unknown): boolean {
	if (Array.isArray(value)) return value.length > 0;
	if (isObject(value)) return Object.keys(value).length > 0;
	return Boolean(value);
}

/** Absolute path with symlinks resolved as far as the path exists. The rest is joined as written. */
export function resolveLoose(path: string): string {
	const absolute = isAbsolute(path) ? path : `${process.cwd()}/${path}`;
	try {
		return realpathSync.native(absolute);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if ((code !== "ENOENT" && code !== "ENOTDIR") || dirname(absolute) === absolute) throw error;
		return join(resolveLoose(dirname(absolute)), basename(absolute));
	}
}

/** Absolute path with symlinks resolved. Fails when the path does not exist. */
export function resolveStrict(path: string): string {
	return realpathSync.native(isAbsolute(path) ? path : `${process.cwd()}/${path}`);
}

/** `path` taken from `folder` unless it is absolute. Leaves ".." for the file system to follow through symlinks. */
export function under(folder: string, path: string): string {
	return isAbsolute(path) ? path : `${folder}/${path}`;
}

/** Writes JSON with two-space indentation. Exclusive refuses an existing file, otherwise the file is replaced atomically. */
export function writeRecord(path: string, record: Json, exclusive = false): void {
	const data = `${JSON.stringify(record, null, 2)}\n`;
	if (exclusive) {
		writeFileSync(path, data, { flag: "wx" });
		return;
	}
	const temporary = join(dirname(path), `.case-${randomBytes(6).toString("hex")}`);
	try {
		writeFileSync(temporary, data, { flag: "wx" });
		renameSync(temporary, path);
	} finally {
		if (existsSync(temporary)) unlinkSync(temporary);
	}
}

export function inputRecord(identifier: string, path: string, role: string, origin: string): JsonObject {
	if (!identifier.trim() || !origin.trim()) throw new Error("input id and origin must be nonempty");
	const resolved = resolveStrict(path);
	if (!statSync(resolved).isFile()) throw new Error("input must be a regular file");
	return { id: identifier, path: resolved, role, origin, sha256: fingerprint(resolved) };
}

export function readRecord(path: string): JsonObject {
	const record = JSON.parse(readFileSync(path, "utf8")) as unknown;
	if (!isObject(record) || record["version"] !== 1) throw new Error("expected a version 1 case object");
	return record;
}

/** Rechecks input hashes and evidence bookkeeping. Returns the problems found. */
export function checkRecord(record: JsonObject, casePath: string, rebuild = false): string[] {
	const errors: string[] = [];
	if (!(MODES as readonly unknown[]).includes(record["mode"])) errors.push("unknown mode");
	for (const key of ["question", "scope", "stop_condition"]) {
		const value = record[key];
		if (typeof value !== "string" || !value.trim()) errors.push(`missing ${key}`);
	}
	const inputs = record["inputs"];
	if (!Array.isArray(inputs) || !inputs.length) return [...errors, "inputs must be a nonempty list"];
	const known = new Map<string, JsonObject>();
	for (const item of inputs) {
		if (!isObject(item)) {
			errors.push("input must be an object");
			continue;
		}
		const identifier = item["id"];
		if (typeof identifier !== "string" || !identifier || known.has(identifier)) {
			errors.push("input ids must be nonempty and unique");
			continue;
		}
		known.set(identifier, item);
		const origin = item["origin"];
		if (!(ROLES as readonly unknown[]).includes(item["role"]) || typeof origin !== "string" || !origin.trim()) {
			errors.push(`${identifier}: missing role or origin`);
		}
		try {
			const recorded = item["path"];
			if (recorded === undefined) throw new Error("no path recorded");
			if (typeof recorded !== "string") throw new Error("path must be a string");
			const path = under(dirname(casePath), recorded);
			if (resolveLoose(path) === resolveLoose(casePath)) throw new Error("case cannot record itself");
			if (fingerprint(path) !== item["sha256"]) errors.push(`${identifier}: changed SHA-256`);
		} catch (error) {
			errors.push(`${identifier}: unavailable input (${error instanceof Error ? error.message : String(error)})`);
		}
	}
	if (![...known.values()].some((item) => item["role"] === "artifact")) errors.push("missing original artifact");
	let findings = get(record, "findings", []);
	if (!Array.isArray(findings)) {
		errors.push("findings must be a list");
		findings = [];
	}
	for (const finding of findings) {
		if (!isObject(finding)) {
			errors.push("finding must be an object");
			continue;
		}
		const label = String(get(finding, "id", "finding"));
		if (!PROVENANCE.includes(finding["provenance"] as string) || !truthy(finding["scope"]) || !truthy(finding["claim"])) {
			errors.push(`${label}: missing claim, provenance or scope`);
		}
		const locators = get(finding, "locators", []);
		if (!Array.isArray(locators) || !locators.length) {
			errors.push(`${label}: missing evidence locators`);
			continue;
		}
		for (const locator of locators) {
			if (!isObject(locator) || !known.has(locator["input"] as string) || !truthy(locator["location"])) {
				errors.push(`${label}: invalid evidence locator`);
			}
		}
		if (finding["provenance"] === "verified") {
			const checks = get(finding, "verification_inputs", []);
			if (!Array.isArray(checks) || !checks.length || checks.some((identifier) => !known.has(identifier as string))) {
				errors.push(`${label}: verified claim needs tracked verification inputs`);
			}
		}
	}
	if (rebuild) {
		const validation = record["validation"];
		if (!isObject(validation)) return [...errors, "missing validation object; see case-record.md"];
		for (const [key, role] of [
			["fixture", "fixture"],
			["reference", "reference-result"],
			["candidate", "candidate-result"],
			["build", "build-receipt"],
			["comparator", "comparator"],
		] as const) {
			const item = known.get(validation[key] as string);
			if (!item || item["role"] !== role) errors.push(`validation.${key}: needs a tracked ${role}`);
		}
		if (!truthy(validation["scope"]) || validation["complete"] !== true) errors.push("validation needs scope and complete=true");
		const counts = isObject(validation["counts"]) ? validation["counts"] : {};
		const values = ["total", "passed", "failed", "unknown"].map((key) => counts[key]);
		if (values.some((value) => !Number.isInteger(value) || (value as number) < 0)) {
			errors.push("validation counts must be nonnegative integers");
		} else {
			const [total, passed, failed, unknown] = values as number[];
			if (total === 0 || (passed as number) + (failed as number) + (unknown as number) !== total || failed || unknown) {
				errors.push("validation counts are empty, inconsistent or contain failures/unknowns");
			}
		}
		const exit = validation["exit_code"];
		if (!Number.isInteger(exit) || exit !== 0) errors.push("validation comparator did not report exit_code=0");
	}
	return errors;
}
