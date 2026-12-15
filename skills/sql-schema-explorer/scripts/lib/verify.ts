// Post-render verification (design §13). Pure functions over the HTML text and payload.
import type { Payload, RenderModule } from "./types.ts";
import { stableStringify } from "./fingerprint.ts";

const DATA_OPEN = '<script type="application/json" id="schema-data">';

export function extractPayload(html: string): Payload | null {
  const start = html.indexOf(DATA_OPEN);
  if (start < 0) return null;
  const end = html.indexOf("</script>", start + DATA_OPEN.length);
  if (end < 0) return null;
  try {
    const value = JSON.parse(html.slice(start + DATA_OPEN.length, end));
    return value && value.format === "schema-explorer/payload@1" ? value : null;
  } catch {
    return null;
  }
}

/** Allowed keys. "*" stands for any key, "[]" for array items. */
type Spec = { [key: string]: Spec | true };

const ref: Spec = { from: true, to: true, kind: true, poly: true, by: true, when: { "*": true }, with: true };
const column: Spec = { name: true, type: true, nullable: true, identity: true, pk: true, default: true, comment: true };
const schemaSpec: Spec = {
  format: true, dialect: true, server: true, database: true, defaultSchema: true, caseSensitive: true,
  tables: { "[]": { schema: true, name: true, kind: true, comment: true, primaryKey: true, unique: true, columns: { "[]": column }, foreignKeys: { "[]": { columns: true, table: true, refColumns: true } } } },
  moduleJoins: { "[]": { from: true, to: true, module: true } },
  discriminators: { "*": true },
};
const overlaySpec: Spec = {
  version: true, title: true, source: { dialect: true, server: true, database: true, kind: true, path: true }, include: { views: true },
  exclude: true, temporary: true, areas: { "*": true }, tables: { "*": true }, notes: { "*": true },
  joinRules: { "[]": { match: true, to: true } },
  joins: { "*": { to: true, by: true, when: { "*": true }, with: { "*": true } } },
  map: { rows: true, labels: { "*": true }, hide: true },
};
const payloadSpec: Spec = {
  format: true, title: true, fingerprint: true,
  generated: { dialect: true, server: true, database: true, user: true, at: true },
  overlay: overlaySpec,
  snapshot: schemaSpec,
  areas: { "[]": { name: true, tables: true, auto: true } },
  tables: { "[]": { name: true, area: true, kind: true, temporary: true, description: true, pk: true, columns: true } },
  refs: { "[]": ref },
  map: { viewBox: true, nodes: { "[]": { table: true, x: true, y: true, w: true } }, edges: { "[]": { from: true, to: true, label: true, poly: true, d: true, lx: true, ly: true, hideLabel: true } }, paths: true },
  counts: { tables: true, columns: true },
  evidence: { codeJoins: { "[]": { from: true, to: true, with: true, tier: true } }, discriminators: { "*": true } },
  codeFingerprint: true,
};

/** Fails on keys outside the payload allowlist, e.g. module `definition`, `approxRows`, or `default` outside snapshot columns. */
export function boundaryErrors(payload: unknown): string[] {
  const errors: string[] = [];
  const walk = (value: unknown, spec: Spec | true, path: string) => {
    if (spec === true || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      const item = spec["[]"];
      if (item) for (const [i, v] of value.entries()) walk(v, item, `${path}[${i}]`);
      return;
    }
    for (const [k, v] of Object.entries(value)) {
      const s = spec["*"] ?? spec[k];
      if (!s || k === "[]") {
        const where = `${path ? `${path}.` : ""}${k}`;
        if (k === "why" || (k === "code" && path === "overlay.source")) errors.push(`data boundary: ${where} must not be embedded (overlay-only)`);
        else if (/^(path|file|line|sites)$/i.test(k)) errors.push(`data boundary: ${where} looks like a source citation`);
        else errors.push(`data boundary: unexpected key ${where}`);
        continue;
      }
      walk(v, s, path ? `${path}.${k}` : k);
    }
  };
  walk(payload, payloadSpec, "");
  if (payload && typeof payload === "object") errors.push(...citationErrors(payload as Payload));
  return errors;
}

const SOURCE_PATH = /[\w.-]*[\\/][\w./\\-]*\.(cs|sql|ts|js|py|vb|java|go|rb|php)\b|\b\w+\.(cs|sql|ts|js|py|vb|java|go|rb|php):\d+\b/i;

/** Free text (title, descriptions, notes, map labels) must not cite source files. Table.column references are skipped. */
export function citationErrors(p: Payload): string[] {
  const errors: string[] = [];
  const columns = new Set((p.snapshot?.tables ?? []).flatMap((t) => t.columns.map((c) => `${t.schema === p.snapshot.defaultSchema ? t.name : `${t.schema}.${t.name}`}.${c.name}`.toLowerCase())));
  const check = (where: string, text: unknown) => {
    if (typeof text !== "string" || !text || columns.has(text.trim().toLowerCase())) return;
    const m = SOURCE_PATH.exec(text);
    if (m) errors.push(`data boundary: ${where} cites a source path (${m[0]}); reword it in the overlay (tables, notes, title, or map.labels)`);
  };
  check("title", p.title);
  check("overlay.title", p.overlay?.title);
  for (const t of p.tables ?? []) { check(`tables.${t.name}.description`, t.description); for (const c of t.columns) check(`tables.${t.name}.${c[0]} note`, c[3]); }
  for (const [k, v] of Object.entries(p.overlay?.tables ?? {})) check(`overlay.tables.${k}`, v);
  for (const [k, v] of Object.entries(p.overlay?.notes ?? {})) check(`overlay.notes.${k}`, v);
  for (const [k, v] of Object.entries(p.overlay?.map?.labels ?? {})) check(`overlay.map.labels.${k}`, v);
  for (const e of p.map?.edges ?? []) check(`map edge ${e.from} -> ${e.to} label`, e.label);
  return errors;
}

export function integrityErrors(p: Payload): string[] {
  const errors: string[] = [];
  const tables = new Map(p.tables.map((t) => [t.name, t]));
  const seen = new Map<string, string>();
  for (const a of p.areas) for (const t of a.tables) {
    if (!tables.has(t)) errors.push(`area ${a.name}: table ${t} missing from payload tables`);
    if (seen.has(t)) errors.push(`table ${t} is in areas ${seen.get(t)} and ${a.name}`);
    seen.set(t, a.name);
    const says = tables.get(t)?.area;
    if (says !== undefined && says !== a.name) errors.push(`table ${t} says area ${says} but is listed in ${a.name}`);
  }
  for (const t of p.tables) if (!seen.has(t.name)) errors.push(`table ${t.name} is in no area`);
  const hasColumn = (table: string, col: string) => !!tables.get(table)?.columns.some((c) => c[0] === col);
  for (const r of p.refs) {
    if (!hasColumn(r.from[0], r.from[1])) errors.push(`ref from ${r.from.join(".")} does not exist`);
    for (const [t, c] of r.to) if (!hasColumn(t, c)) errors.push(`ref ${r.from.join(".")} -> ${t}.${c} does not exist`);
    if (r.by && !hasColumn(r.from[0], r.by)) errors.push(`ref ${r.from.join(".")} by ${r.by} does not exist`);
    if (r.with) {
      const [target, ...more] = r.to;
      if (!target || more.length) errors.push(`ref ${r.from.join(".")} has companions but ${r.to.length} targets`);
      else for (const [f, t] of r.with) if (!hasColumn(r.from[0], f) || !hasColumn(target[0], t)) errors.push(`ref ${r.from.join(".")} companion ${f} -> ${t} does not exist`);
    }
  }
  const nodes = new Set(p.map.nodes.map((n) => n.table));
  for (const n of nodes) if (!tables.has(n)) errors.push(`map node ${n} is not a payload table`);
  for (const e of p.map.edges) if (!nodes.has(e.from) || !nodes.has(e.to)) errors.push(`map edge ${e.from} -> ${e.to} references a missing node`);
  for (const path of p.map.paths) for (const t of path) if (!tables.has(t)) errors.push(`map path entry ${t} is not a payload table`);
  const columns = p.tables.reduce((n, t) => n + t.columns.length, 0);
  if (p.counts.tables !== p.tables.length || p.counts.columns !== columns) errors.push(`header counts ${p.counts.tables}/${p.counts.columns} differ from payload ${p.tables.length}/${columns}`);
  return errors;
}

export function htmlErrors(html: string): string[] {
  const errors: string[] = [];
  const slots = html.split(DATA_OPEN).length - 1;
  if (slots !== 1) errors.push(`expected exactly one schema-data block, found ${slots}`);
  if (html.includes("__DATA__")) errors.push("template slot __DATA__ is still present");
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  for (const [i, [, attributes = "", body = ""]] of scripts.entries()) {
    if (/type\s*=\s*["']?application\/json/i.test(attributes)) continue;
    if (/\bsrc\s*=/i.test(attributes)) { errors.push(`script ${i + 1} loads an external file`); continue; }
    try { new Function(body); } catch (e) { errors.push(`script ${i + 1} does not compile: ${(e as Error).message}`); }
  }
  for (const m of html.matchAll(/\b(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\//gi)) errors.push(`external reference: ${html.slice(m.index, m.index + 60)}`);
  for (const m of html.matchAll(/url\(\s*["']?\s*(?:https?:)?\/\//gi)) errors.push(`external url(): ${html.slice(m.index, m.index + 60)}`);
  if (/@import\b/i.test(html)) errors.push("stylesheet @import found");
  if (/<link\b[^>]*rel\s*=\s*["']?stylesheet/i.test(html)) errors.push("external stylesheet link found");
  const firstInHead = /<head\b[^>]*>\s*(<[a-z]+)/i.exec(html)?.[1];
  if (firstInHead?.toLowerCase() !== "<script") errors.push("theme script is not the first element in <head>");
  const toggle = [...html.matchAll(/<button\b[^>]*>/gi)].find((b) => /class\s*=\s*["'][^"']*\btheme-toggle\b/i.test(b[0]));
  if (!toggle || !/aria-label\s*=\s*["'][^"']+["']/i.test(toggle[0])) errors.push("theme toggle button with aria-label not found");
  return errors;
}

/** Full check. With `expected`, the embedded payload must deep-equal it; with `render`, re-rendering must reproduce the file byte for byte. */
export function verify(html: string, opts: { expected?: Payload; render?: RenderModule["render"] } = {}): { errors: string[]; payload: Payload | null } {
  const errors = htmlErrors(html);
  const payload = extractPayload(html);
  if (!payload) return { errors: [...errors, "schema-data payload is missing or not valid JSON"], payload: null };
  if (opts.expected && stableStringify(JSON.parse(JSON.stringify(opts.expected))) !== stableStringify(payload)) errors.push("embedded payload differs from the rendered payload (JSON round trip)");
  errors.push(...boundaryErrors(payload), ...integrityErrors(payload));
  if (opts.render) {
    const again = opts.render(payload);
    if (again !== html) errors.push("the file does not match a fresh render of its embedded payload (built by another skill version, or edited by hand); run build to regenerate it");
  }
  return { errors, payload };
}
