import { basename, extname } from "node:path";
import { API_EXTENSIONS, looksLikeContract } from "../adapters/api.ts";
import { DATA_FORMATS, dataFormatFor, type DataFormat } from "../adapters/data.ts";
import { isServerUrl, SQLITE_EXTENSIONS } from "../adapters/database.ts";
import { ENCRYPTED_MAGIC, PARQUET_MAGIC } from "../adapters/parquet.ts";
import { SQL_EXTENSIONS } from "../adapters/sql.ts";
import { type Access, decodeText } from "./core.ts";

export type Route = { domain: "data"; format?: DataFormat } | { domain: "api" | "database" | "sql" };

const DOMAINS = ["data", "api", "database", "sql"] as const;
const DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt", ".xls", ".odt", ".odp", ".ods", ".epub", ".rtf", ".eml", ".msg"]);
const BINARY_EXTENSIONS = new Set([".exe", ".dll", ".sys", ".so", ".o", ".obj", ".a", ".lib", ".wasm", ".elf", ".ko"]);

/** Parses --as: data, api, database, sql (a schema file or dump), or a data format such as json or parquet. */
export function parseAs(value: string): Route {
  const normalized = value.toLowerCase();
  if ((DOMAINS as readonly string[]).includes(normalized)) return { domain: normalized } as Route;
  if ((DATA_FORMATS as readonly string[]).includes(normalized)) return { domain: "data", format: normalized as DataFormat };
  throw new Error(`--as takes ${DOMAINS.join("|")} or a data format (${DATA_FORMATS.join("|")})`);
}

/** One-line refusal naming the skill that owns an input schema-peek does not read. */
function refusal(name: string, magic: string): Error | undefined {
  const extension = extname(name).toLowerCase();
  if (["MZ", "\x7fELF", "\0asm", "!<arch>"].some((prefix) => magic.startsWith(prefix)) || BINARY_EXTENSIONS.has(extension)) {
    return new Error(`${basename(name)} is a binary: use the binary-peek skill`);
  }
  if (magic.startsWith("%PDF-") || DOCUMENT_EXTENSIONS.has(extension) || (magic.startsWith("PK\x03\x04") && extension !== ".xlsx")) {
    return new Error(`${basename(name)} is a document or archive: use the to-markdown skill (--contents lists its outline)`);
  }
  if ([".html", ".htm", ".xhtml"].includes(extension)) {
    return new Error(`${basename(name)} is HTML: use the to-markdown skill to read it as Markdown`);
  }
  if ([".md", ".mdx", ".markdown"].includes(extension)) {
    return new Error(`Markdown is not read here; list its headings with rg -n '^#{1,6} ' ${basename(name)}`);
  }
  return undefined;
}

/**
 * Picks an adapter from the name, magic bytes, and a JSON or YAML header sniff.
 * `header` is the first 4 KB of a local file, or undefined when content may not be read before routing.
 */
export function routeTarget(target: string, name: string, header: Uint8Array | undefined, access: Access | undefined): Route {
  if (/^https?:\/\//i.test(target)) throw new Error("schema-peek does not fetch URLs; save the file and pass its path");
  if (isServerUrl(target)) return { domain: "database" };
  const magic = header ? Buffer.from(header.subarray(0, 16)).toString("latin1") : "";
  const refused = refusal(name, magic);
  if (refused) throw refused;
  if (magic.startsWith("SQLite format 3\0")) return { domain: "database" };
  if (magic.startsWith(PARQUET_MAGIC) || magic.startsWith(ENCRYPTED_MAGIC)) return { domain: "data", format: "parquet" };
  const extension = extname(name).toLowerCase();
  const dataFormat = dataFormatFor(name);
  if (dataFormat === "json" || dataFormat === "yaml") {
    if (access === "declared") return { domain: "api" };
    return header && looksLikeContract(decodeText(header)) ? { domain: "api" } : { domain: "data", format: dataFormat };
  }
  if (dataFormat) return { domain: "data", format: dataFormat };
  if (API_EXTENSIONS.includes(extension)) return { domain: "api" };
  if (SQLITE_EXTENSIONS.includes(extension)) return { domain: "database" };
  if (SQL_EXTENSIONS.includes(extension)) return { domain: "sql" };
  throw new Error(`${basename(name)} is not a data file, contract, SQL schema or database; if it is one, name its format with --as. For source code use the code-symbol-search skill`);
}
