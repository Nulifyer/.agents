// Recovers embedded sources from a local or inline v3 source map, without fetching URLs.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fingerprint, get, isObject, type Json, type JsonObject, resolveLoose, resolveStrict, under } from "./case.ts";

type Entry = { source: string; source_root: Json; content: string | null };

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The scheme, network location and path of a URL reference. Query, fragment and ;parameters are dropped from the path. */
export function urlParts(reference: string): { scheme: string; netloc: string; path: string } {
	let rest = reference;
	let scheme = "";
	const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
	if (match?.[1]) {
		scheme = match[1].toLowerCase();
		rest = rest.slice(match[0].length);
	}
	let netloc = "";
	if (rest.startsWith("//")) {
		const end = rest.slice(2).search(/[/?#]/);
		netloc = end < 0 ? rest.slice(2) : rest.slice(2, end + 2);
		rest = end < 0 ? "" : rest.slice(end + 2);
	}
	const path = rest.split("#", 1)[0]?.split("?", 1)[0] ?? "";
	return { scheme, netloc, path: path.replace(/;[^/]*$/, "") };
}

/** Percent-decodes to bytes, then reads them as strict UTF-8. */
function unquote(text: string): string {
	return utf8.decode(unquoteBytes(text));
}

function unquoteBytes(text: string): Buffer {
	const bytes: number[] = [];
	const encoded = Buffer.from(text, "utf8");
	for (let index = 0; index < encoded.length; index++) {
		const byte = encoded[index] as number;
		const hex = encoded.subarray(index + 1, index + 3).toString("latin1");
		if (byte === 0x25 && /^[0-9A-Fa-f]{2}$/.test(hex)) {
			bytes.push(Number.parseInt(hex, 16));
			index += 2;
		} else bytes.push(byte);
	}
	return Buffer.from(bytes);
}

function strictBase64(payload: string): Buffer {
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 !== 0) throw new Error("invalid base64 data in sourceMappingURL");
	return Buffer.from(payload, "base64");
}

function* flattenMap(document: unknown): Generator<Entry> {
	if (!isObject(document) || document["version"] !== 3) throw new Error("expected source-map version 3");
	if (Object.hasOwn(document, "sections")) {
		const sections = document["sections"];
		if (!Array.isArray(sections)) throw new Error("sections must be a list");
		for (const section of sections) {
			if (!isObject(section) || !Object.hasOwn(section, "map")) throw new Error("indexed section URL is not fetched; supply an embedded map");
			yield* flattenMap(section["map"]);
		}
		return;
	}
	const sources = document["sources"];
	const contents = get(document, "sourcesContent", Array.isArray(sources) ? sources.map(() => null) : []);
	if (!Array.isArray(sources) || !Array.isArray(contents) || sources.length !== contents.length) {
		throw new Error("sources and sourcesContent must be equal-length lists");
	}
	for (const [index, source] of sources.entries()) {
		const content = contents[index];
		if (typeof source !== "string" || (content !== null && typeof content !== "string")) throw new Error("invalid embedded source entry");
		yield { source, source_root: get(document, "sourceRoot", ""), content: content as string | null };
	}
}

/** The extension of a URL path's last segment, from its last dot. A leading or trailing dot gives none. */
function suffixOf(path: string): string {
	const name = path.replace(/\/+$/, "").split("/").at(-1) ?? "";
	const dot = name.lastIndexOf(".");
	return dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
}

function within(folder: string, path: string): boolean {
	const offset = relative(folder, path);
	return offset !== "" && !offset.startsWith("..") && !isAbsolute(offset);
}

export function recoverMap(options: { artifact: string; map?: string; out: string }): JsonObject {
	const artifact = resolveStrict(options.artifact);
	const before = fingerprint(artifact);
	const data = utf8.decode(readFileSync(artifact)).replace(/\r\n?/g, "\n");
	const references = [...data.matchAll(/(?:\/\/[#@]|\/\*[#@])\s*sourceMappingURL\s*=\s*([^\s*]+)/g)].map((match) => match[1] as string);
	const reference = references.at(-1);
	let mapPath: string | undefined;
	let mapBytes: Buffer;
	let relationship = "explicit companion; generated-to-original correspondence unverified";
	if (options.map) {
		mapPath = resolveStrict(options.map);
		mapBytes = readFileSync(mapPath);
		if (reference && !reference.startsWith("data:")) {
			const parsed = urlParts(reference);
			if (!parsed.scheme && !parsed.netloc && resolveLoose(under(dirname(artifact), unquote(parsed.path))) === mapPath) {
				relationship = "local sourceMappingURL resolves to supplied companion";
			}
		}
	} else if (reference?.startsWith("data:")) {
		const comma = reference.indexOf(",");
		if (comma < 0) throw new Error("data URL in sourceMappingURL has no comma");
		const header = reference.slice(0, comma);
		const payload = reference.slice(comma + 1);
		mapBytes = header.includes(";base64") ? strictBase64(payload) : unquoteBytes(payload);
		relationship = "source map embedded in hashed artifact";
	} else if (reference) {
		const parsed = urlParts(reference);
		if (parsed.scheme || parsed.netloc) throw new Error("remote source map is not fetched; supply a downloaded local map with --map");
		mapPath = resolveStrict(under(dirname(artifact), unquote(parsed.path)));
		if (!within(dirname(artifact), mapPath)) throw new Error("sourceMappingURL leaves artifact directory; use explicit --map for this companion");
		mapBytes = readFileSync(mapPath);
		relationship = "local sourceMappingURL resolves to companion";
	} else throw new Error("no sourceMappingURL found; supply --map");
	const document = JSON.parse(utf8.decode(mapBytes).replace(/^﻿/, "")) as unknown;
	const entries = [...flattenMap(document)];
	// Artifact-controlled names never become destination paths.
	if (existsSync(options.out)) throw new Error(`output directory already exists: ${options.out}`);
	mkdirSync(dirname(resolveLoose(options.out)), { recursive: true });
	mkdirSync(options.out);
	const recovered: JsonObject[] = [];
	const missing: JsonObject[] = [];
	entries.forEach(({ content, ...entry }, index) => {
		if (content === null) {
			missing.push(entry);
			return;
		}
		let suffix = suffixOf(urlParts(entry.source).path);
		if (!/^\.[A-Za-z0-9]{1,10}$/.test(suffix)) suffix = ".txt";
		const name = `source-${String(index).padStart(6, "0")}${suffix}`;
		const destination = join(options.out, name);
		writeFileSync(destination, content, "utf8");
		recovered.push({ ...entry, path: name, sha256: fingerprint(destination) });
	});
	if (fingerprint(artifact) !== before || (mapPath && !readFileSync(mapPath).equals(mapBytes))) {
		throw new Error("input changed during source recovery; retained output is incomplete");
	}
	const result: JsonObject = {
		version: 1,
		artifact_sha256: before,
		map_sha256: createHash("sha256").update(mapBytes).digest("hex"),
		relationship,
		recovered,
		missing,
		state: missing.length ? "partial" : "complete",
		network: false,
		limit: "Embedded sources recovered verbatim; mappings and generated-code equivalence are not validated.",
	};
	writeFileSync(join(options.out, "manifest.json"), `${JSON.stringify(result, null, 2)}\n`);
	return {
		output: resolveStrict(options.out),
		state: result["state"] as Json,
		recovered: recovered.length,
		missing: missing.length,
		relationship,
		limit: result["limit"] as Json,
	};
}
