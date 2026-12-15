// Code tree walk: include list, skipped dirs, excludes, secret-file names, size cap, BOM decoding.
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, relative, resolve as resolvePath, sep } from "node:path";
import { Glob } from "bun";

export const CODE_EXTENSIONS = [
  ".sql", ".cs", ".vb", ".fs", ".cshtml", ".razor", ".aspx", ".ascx", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte",
  ".py", ".ipynb", ".java", ".kt", ".kts", ".scala", ".groovy", ".go", ".rb", ".php", ".rs", ".swift", ".dart", ".c", ".cc", ".cpp", ".h", ".hpp",
  ".ps1", ".psm1", ".sh", ".pl", ".r", ".ex", ".exs", ".prisma", ".dbml", ".xml",
];
const SKIP_DIRS = new Set([".git", ".svn", "node_modules", "bin", "obj", "dist", "build", "target", "vendor", ".vs", ".idea", ".gradle", ".next", ".nuxt", ".venv", "venv", "site-packages", "__pycache__", "coverage"]);
/** NuGet's restore folder holds `Name.1.2.3` directories. `packages` in a JavaScript monorepo is source. */
const isNugetFolder = (name: string, path: string) => name.toLowerCase() === "packages" && readdirSync(path).some((n) => /\.\d+\.\d+(?:\.\d+)*(?:-[\w.]+)?$/.test(n));
/** XML that holds SQL or table mappings. Other XML is not code. */
const MAPPING_XML = /<(?:mapper|sqlMap|hibernate-mapping)\b/;
const SKIP_PATHS = ["wwwroot/lib"];
const MAX_BYTES = 1_000_000;

/** File names that may hold secrets or connection strings. Never opened. */
export function isSecretName(name: string): boolean {
  const n = name.toLowerCase();
  return /\.config$/.test(n) || /^appsettings.*\.json$/.test(n) || n.startsWith(".env") || /\.(pfx|p12|pem|key|crt|cer|snk|jks|keystore|publishsettings|pubxml)$/.test(n)
    || /^id_(rsa|dsa|ecdsa|ed25519)/.test(n) || /secret|credential|connectionstring/.test(n);
}

export interface CodeFile { root: string; rel: string; abs: string; ext: string; text: string }
export interface WalkResult { files: CodeFile[]; counts: Record<string, number>; skipped: { path: string; reason: string }[] }
export interface WalkSource { root: string; label: string; exclude: string[] }

export function decode(buf: Uint8Array): string | null {
  let text: string;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = new TextDecoder("utf-16").decode(buf.subarray(2));
  else if (buf[0] === 0xfe && buf[1] === 0xff) text = new TextDecoder("utf-16be" as Bun.Encoding).decode(buf.subarray(2));
  else text = new TextDecoder("utf-8").decode(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? buf.subarray(3) : buf);
  return text.includes("\0") ? null : text;
}

/** The string lines of a notebook's JSON as plain text. Other lines become empty, so line numbers stay those of the file. */
const notebookSource = (json: string) => json.split("\n").map((line) => {
  try { return String(JSON.parse(line.match(/^\s*("(?:[^"\\]|\\.)*")\s*,?\s*$/)?.[1] ?? '""')).replace(/\n$/, ""); } catch { return ""; }
}).join("\n");

const excluded = (rel: string, patterns: Glob[]) => patterns.some((g) => g.match(rel));

/** `read` is injectable so tests can prove which files were opened. */
export function walkCode(sources: WalkSource[], read: (abs: string) => Uint8Array = (p) => readFileSync(p)): WalkResult {
  const files: CodeFile[] = [];
  const counts: Record<string, number> = {};
  const skipped: WalkResult["skipped"] = [];
  for (const source of sources) {
    const root = resolvePath(source.root);
    const patterns = source.exclude.flatMap((p) => { const q = p.replace(/\\/g, "/").replace(/\/$/, ""); return [new Glob(q), new Glob(`${q}/**`)]; });
    const rels: string[] = [];
    const visit = (dirRel: string) => {
      let entries: Dirent[];
      try { entries = readdirSync(dirRel ? `${root}${sep}${dirRel.split("/").join(sep)}` : root, { withFileTypes: true }); } catch { skipped.push({ path: `${root}/${dirRel}`, reason: "unreadable directory" }); return; }
      for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name.toLowerCase()) || SKIP_PATHS.some((p) => rel.toLowerCase().endsWith(p)) || excluded(`${rel}/__sse_probe__`, patterns) || isNugetFolder(e.name, `${root}${sep}${rel.split("/").join(sep)}`)) continue;
          visit(rel);
        } else if (e.isFile()) rels.push(rel);
      }
    };
    visit("");
    for (const rel of rels) {
      const parts = rel.split("/");
      if (parts.slice(0, -1).some((p) => SKIP_DIRS.has(p.toLowerCase())) || SKIP_PATHS.some((p) => rel.toLowerCase().includes(`${p}/`))) continue;
      const name = basename(rel);
      const dot = name.lastIndexOf(".");
      const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
      if (!CODE_EXTENSIONS.includes(ext) || isSecretName(name) || /\.min\.\w+$/i.test(name)) continue;
      if (excluded(rel, patterns)) continue;
      const abs = `${root}${sep}${parts.join(sep)}`;
      let size = 0;
      try { size = statSync(abs).size; } catch { skipped.push({ path: abs, reason: "unreadable" }); continue; }
      if (size > MAX_BYTES) { skipped.push({ path: abs, reason: "larger than 1 MB" }); continue; }
      let text = decode(read(abs));
      if (text === null) { skipped.push({ path: abs, reason: "binary or unknown encoding" }); continue; }
      if (ext === ".xml" && !MAPPING_XML.test(text)) continue;
      if (ext === ".ipynb") text = notebookSource(text);
      const top = parts.length > 1 ? parts[0] : ".";
      const key = `${source.label}/${top}`.replace(/^\.\//, "");
      counts[key] = (counts[key] ?? 0) + 1;
      files.push({ root, rel, abs, ext, text });
    }
  }
  return { files, counts, skipped };
}

export const relativeTo = (from: string, to: string) => relative(from, to).split(sep).join("/") || ".";
