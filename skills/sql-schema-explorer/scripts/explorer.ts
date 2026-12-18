#!/usr/bin/env bun
// sql-schema-explorer CLI: prepare | build | check. See SKILL.md.
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import type { Analysis, AnalyzeModule, CodeEvidence, CodeSource, LayoutModule, LiveDialect, Overlay, Provenance, RenderModule, Schema } from "./lib/types.ts";
import { skillTempDir } from "../../../lib/temp.ts";
import { extractCatalog } from "./lib/extract.ts";
import { keyCollisions, normalizeCatalog, schemaErrors } from "./lib/normalize.ts";
import { connectionDialect, fileName, findConnection, listConnections, pickConnection, SqlgoError, type SavedConnection, type Target } from "./lib/sqlgo.ts";
import { JsonError, type ParsedJson, parseJson } from "./lib/json.ts";
import { canonicalize, Catalog, checkOverlay, draftOverlay, formatOverlay, membership, refreshOverlay, type RefreshResult, removedDecisions, shapeErrors } from "./lib/overlay.ts";
import { acceptedCodeJoins, type CodeJoinsEvidence, type Identity, resolve } from "./lib/resolve.ts";
import { buildReview, drift, type Drift } from "./lib/review.ts";
import { extractPayload, verify } from "./lib/verify.ts";
import { codeFingerprint, fingerprint } from "./lib/fingerprint.ts";
import { codeEvidence, scanCode, type CodeScan } from "./lib/code/scan.ts";

type Deps = AnalyzeModule & LayoutModule & RenderModule;

class UsageError extends Error {}
class Fail extends Error {}

const USAGE = `usage:
  bun scripts/explorer.ts prepare --out <docs/name.html> [--conn <sqlgo name>] [--database <db or SQLite file>] [--source <schema.json>] [--code <dir> [--code-exclude <glob>]...]... [--title <text>] [--force]
  bun scripts/explorer.ts build --out <docs/name.html>
  bun scripts/explorer.ts check <docs/name.html>`;

async function loadDeps(): Promise<Deps> {
  const override = process.env.SQL_SCHEMA_EXPLORER_DEPS;
  if (override) return (await import(isAbsolute(override) ? override : resolvePath(override))) as Deps;
  const [a, l, r] = await Promise.all([import("./lib/analyze.ts"), import("./lib/layout.ts"), import("./lib/render.ts")]);
  return { analyze: a.analyze, layoutMap: l.layoutMap, render: r.render };
}

interface CodeFlag { path: string; exclude: string[] }
interface Flags { out?: string; conn?: string; database?: string; source?: string; title?: string; force?: true; help?: true }

const VALUE_FLAGS = ["out", "conn", "database", "source", "title"] as const;
const isValueFlag = (k: string): k is (typeof VALUE_FLAGS)[number] => (VALUE_FLAGS as readonly string[]).includes(k);

function parseArgs(argv: string[]): { command: string; flags: Flags; rest: string[]; code: CodeFlag[] } {
  const [command = "", ...tail] = argv;
  const flags: Flags = {};
  const rest: string[] = [];
  const code: CodeFlag[] = [];
  const args = tail.values();
  for (const a of args) {
    if (a === "--force") flags.force = true;
    else if (a === "--help" || a === "-h") flags.help = true;
    else if (a.startsWith("--")) {
      const [k, v] = a.includes("=") ? [a.slice(2, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a.slice(2), args.next().value];
      if (k !== "code" && k !== "code-exclude" && !isValueFlag(k)) throw new UsageError(`unknown option --${k}`);
      if (v === undefined) throw new UsageError(`missing value for --${k}`);
      if (k === "code") code.push({ path: v, exclude: [] });
      else if (k === "code-exclude") {
        const last = code.at(-1);
        if (!last) throw new UsageError("--code-exclude must follow a --code <dir>");
        last.exclude.push(v);
      }
      else flags[k] = v;
    } else rest.push(a);
  }
  return { command, flags, rest, code };
}

interface Paths { out: string; overlay: string; work: string }

function pathsFor(out: string): Paths {
  const abs = resolvePath(out);
  if (!/\.html?$/i.test(abs)) throw new UsageError("--out must end in .html");
  const env = process.env.SQL_SCHEMA_EXPLORER_TMP;
  const base = env ? join(env, "sql-schema-explorer") : skillTempDir("sql-schema-explorer");
  const hash = createHash("sha1").update(abs.toLowerCase()).digest("hex").slice(0, 8);
  return { out: abs, overlay: abs.replace(/\.html?$/i, ".overlay.json"), work: join(base, hash) };
}

function readOverlay(path: string): { overlay: Overlay; duplicates: string[] } {
  let parsed: ParsedJson;
  try {
    parsed = parseJson(readFileSync(path, "utf8"));
  } catch (e) {
    if (e instanceof JsonError) throw new Fail(`${path}: JSON error ${e.message}`);
    throw e;
  }
  const shape = shapeErrors(parsed.value);
  if (shape.length) throw new Fail(`${path}:\n${shape.map((s) => `  error: ${s}`).join("\n")}`);
  return { overlay: parsed.value as Overlay, duplicates: parsed.duplicates };
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { throw new Fail(`${path} is damaged; run prepare again`); }
}

function writeJson(path: string, value: unknown) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function loadSchemaFile(path: string): Schema {
  const parsed = (() => {
    try { return parseJson(readFileSync(path, "utf8")).value as { server?: unknown } | null; } catch (e) { throw new Fail(`${path}: ${e instanceof JsonError ? `JSON error ${e.message}` : (e as Error).message}`); }
  })();
  if (parsed && parsed.server === undefined) parsed.server = null;
  const errors = schemaErrors(parsed);
  if (errors.length) throw new Fail(`${path} is not a valid schema@1 file:\n${errors.slice(0, 40).map((e) => `  error: ${e}`).join("\n")}${errors.length > 40 ? `\n  … ${errors.length - 40} more` : ""}`);
  return parsed as Schema;
}

const osUser = () => process.env.USERNAME ?? process.env.USER ?? (() => { try { return userInfo().username; } catch { return "unknown"; } })();

function ignoreSet(cat: Catalog, overlay: Overlay): Set<string> {
  const m = membership(cat, overlay);
  return new Set([...m.excluded, ...m.temporary]);
}

interface BuildInput {
  schema: Schema; overlay: Overlay; duplicates: string[]; generated: Provenance; paths: Paths; deps: Deps;
  drift?: Drift | null; notes?: string[]; previousOverlay?: Overlay | null;
  /** Accepted code evidence (from the work dir or the embedded payload); null when no code was scanned. */
  code?: CodeJoinsEvidence | null;
  /** Set when the schema or code evidence comes from the page instead of the work dir. */
  identity?: Identity;
}

const REMOVED_CAP = 20;

/** One warning plus capped detail lines for decisions that the previous build had and the overlay lost. */
function removedWarning(removed: string[]): string[] {
  if (!removed.length) return [];
  const shown = removed.slice(0, REMOVED_CAP).map((r) => `    removed: ${r}`);
  if (removed.length > REMOVED_CAP) shown.push(`    … ${removed.length - REMOVED_CAP} more`);
  return [`  warning: ${removed.length} decisions from the last build are missing from the overlay although their tables/columns still exist; restore them or confirm the removal`, ...shown];
}

/** Validate, resolve, render, verify, write. Returns stdout text; throws Fail on errors. */
function buildPage(input: BuildInput): string {
  const { schema, overlay, deps, paths } = input;
  const cat = new Catalog(schema);
  const check = checkOverlay(cat, overlay, input.duplicates);
  const nameOnly = input.identity?.schema ? cat.entries.filter((e) => !e.table.columns.length) : [];
  const hint = nameOnly.length ? `\nThe page stores excluded tables by name only (${nameOnly.map((e) => e.key).join(", ")}); run prepare to load their columns.` : "";
  if (check.errors.length) throw new Fail(`overlay errors (${check.errors.length}):\n${check.errors.map((e) => `  error: ${e}`).join("\n")}${hint}`);
  const restored = nameOnly.filter((e) => !check.membership.excluded.has(e.key));
  if (restored.length) throw new Fail(`no longer excluded: ${restored.map((e) => e.key).join(", ")}${hint}`);
  // Name and module guesses never see code evidence, so work-dir and embedded builds resolve the same guesses.
  const analysis = deps.analyze(schema, { ignore: ignoreSet(cat, overlay) });
  const resolved = resolve(schema, overlay, analysis, input.generated, check, deps, input.code ?? null, input.identity);
  const html = deps.render(resolved.payload);
  if (deps.render(resolved.payload) !== html) throw new Fail("render is not deterministic: two renders of the same payload differ");
  const verdict = verify(html, { expected: resolved.payload, render: deps.render });
  if (verdict.errors.length) throw new Fail(`verification failed (${verdict.errors.length}):\n${verdict.errors.map((e) => `  error: ${e}`).join("\n")}`);
  mkdirSync(dirname(paths.out), { recursive: true });
  writeFileSync(paths.out, html);
  const p = resolved.payload;
  const kinds = { fk: 0, confirmed: 0, code: 0, inferred: 0 };
  for (const r of p.refs) kinds[r.kind]++;
  const m = check.membership;
  const warnings = [...check.warnings, ...resolved.warnings];
  const g = p.generated;
  const lines = [
    `built ${paths.out} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`,
    `overlay ${paths.overlay}`,
    `${p.counts.tables} tables/views, ${p.counts.columns} columns, ${p.areas.length} areas, ${m.temporaryTables.length} temporary, ${m.views.length} views (auto), ${m.excluded.size} excluded`,
    `refs: fk ${kinds.fk}, confirmed ${kinds.confirmed}, code ${kinds.code}, inferred ${kinds.inferred}; composite ${p.refs.filter((r) => r.with?.length).length}; rejected ${resolved.rejected.length}; undecided (not drawn) ${resolved.pending.length}; map ${p.map.nodes.length} nodes, ${p.map.edges.length} edges`,
    `source: ${g.database}${g.server ? ` on ${g.server}` : ""} (${g.dialect}), extracted ${g.at} by ${g.user}`,
  ];
  if (p.evidence) {
    const high = p.evidence.codeJoins.filter((j) => j.tier === "high").length;
    lines.push(`code evidence: ${p.evidence.codeJoins.length} accepted joins (${high} high, ${p.evidence.codeJoins.length - high} medium); ${resolved.conflicts.length} overridden by the overlay`);
  }
  const d = input.drift;
  if (d && (d.addedTables.length || d.removedTables.length || d.addedColumns.length || d.removedColumns.length || d.typeChanges.length)) {
    lines.push(`drift: +${d.addedTables.length}/-${d.removedTables.length} tables, +${d.addedColumns.length}/-${d.removedColumns.length} columns, ${d.typeChanges.length} type changes`);
  }
  for (const n of input.notes ?? []) lines.push(`note: ${n}`);
  const removed = input.previousOverlay ? removedDecisions(cat, input.previousOverlay, overlay) : [];
  lines.push(`warnings: ${warnings.length + (removed.length ? 1 : 0)}`, ...warnings.map((w) => `  warning: ${w}`), ...removedWarning(removed));
  return `${lines.join("\n")}\n`;
}

interface Meta { baseFingerprint: string | null; fingerprint: string; generated: Provenance; baseCodeFingerprint?: string | null; codeFingerprint?: string | null }

const codeSourcePath = (c: CodeSource) => (typeof c === "string" ? c : c.path);
const codeSourceExclude = (c: CodeSource) => (typeof c === "string" ? [] : c.exclude ?? []);

interface Extraction { dialect: LiveDialect; target: Target; database: string; server: string | null; /** SQLite file relative to the overlay, when it was given as a file. */ path?: string }

const SQLITE_HEADER = "SQLite format 3\0";

/** sqlgo creates a missing SQLite file when it opens it, so the file is checked first. */
function sqliteFile(path: string): string {
  if (!existsSync(path)) throw new Fail(`SQLite file ${path} does not exist`);
  if (!isSqlite(path)) throw new Fail(`${path} is not a SQLite database`);
  return path;
}

function isSqlite(path: string): boolean {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
  const file = openSync(path, "r");
  try {
    const head = Buffer.alloc(SQLITE_HEADER.length);
    return readSync(file, head, 0, head.length, 0) === head.length && head.toString("latin1") === SQLITE_HEADER;
  } finally { closeSync(file); }
}

/** Decides what to connect to: a SQLite file, the named connection, or the saved connection that matches the overlay's source. */
async function chooseSource(flags: Flags, live: Exclude<Overlay["source"], { kind: "file" }> | null, overlayDir: string): Promise<Extraction> {
  const fromFile = (path: string): Extraction => ({ dialect: "sqlite", target: { file: sqliteFile(path) }, database: basename(path), server: null, path: relative(overlayDir, path).replaceAll("\\", "/") });
  const noSource = () => new UsageError("a first extraction needs --conn <sqlgo connection>, --database <SQLite file>, or --source <schema.json>");
  if (!flags.conn) {
    if (flags.database && (isSqlite(resolvePath(flags.database)) || live?.dialect === "sqlite")) return fromFile(resolvePath(flags.database));
    if (!flags.database && live?.path) return fromFile(resolvePath(overlayDir, live.path));
    if (!live) throw noSource();
  }
  let connections: SavedConnection[] = [];
  try { connections = await listConnections(); } catch (e) { if (!flags.conn) throw e; }
  let conn: SavedConnection;
  if (flags.conn) conn = connections.length ? findConnection(connections, flags.conn) : { name: flags.conn, driver: live?.dialect ?? "mssql", host: "", database: "" };
  else if (live) conn = pickConnection(connections, live.dialect, live.server, flags.database ?? live.database);
  else throw noSource();
  const dialect = connectionDialect(conn.driver);
  if (!dialect) throw new Fail(`live extraction does not support the ${conn.driver} driver (supported: SQL Server, PostgreSQL, MySQL, MariaDB, SQLite); write a schema file and pass --source (see references/sources.md)`);
  if (dialect === "sqlite") {
    // Open the file itself, read-only, instead of the read-write connection.
    if (!conn.database) throw new Fail(`sqlgo connection ${conn.name} has no SQLite file`);
    const file = sqliteFile(resolvePath(conn.database));
    return { dialect, target: { file }, database: fileName(file), server: null };
  }
  const database = flags.database ?? (live?.database || conn.database);
  if (!database) throw new UsageError(`--database is required: connection ${conn.name} names no database`);
  return { dialect, target: { connection: conn.name }, database, server: conn.host || live?.server || null };
}

async function prepare(flags: Flags, codeFlags: CodeFlag[], deps: Deps): Promise<string> {
  const out = flags.out;
  if (!out) throw new UsageError("prepare needs --out <docs/name.html>");
  const paths = pathsFor(out);
  const htmlExists = existsSync(paths.out);
  const html = htmlExists ? readFileSync(paths.out, "utf8") : null;
  const embedded = html ? extractPayload(html) : null;
  const overlayExists = existsSync(paths.overlay);
  if (htmlExists && !embedded && !overlayExists && !flags.force) throw new Fail(`${paths.out} is not a generated page; move it or pass --force`);
  const changes: string[] = [];
  let loaded = overlayExists ? readOverlay(paths.overlay) : null;
  if (!loaded && embedded) {
    loaded = { overlay: embedded.overlay, duplicates: [] };
    changes.push("recovered the overlay from the page's embedded payload (it does not store joins.*.why or source.code; pass --code again to rescan code)");
  }
  const mode = loaded ? "refresh" : "fresh";
  const overlayDir = dirname(paths.overlay);

  // Code sources: flags replace the overlay's list.
  for (const c of codeFlags) if (!existsSync(resolvePath(c.path))) throw new Fail(`--code ${c.path}: no such directory`);
  const prior = loaded?.overlay.source;
  const codeSources: CodeSource[] | undefined = codeFlags.length
    ? codeFlags.map((c) => { const rel = relative(overlayDir, resolvePath(c.path)).replaceAll("\\", "/") || "."; return c.exclude.length ? { path: rel, exclude: c.exclude } : rel; })
    : prior?.code;

  // Schema source
  const sourceFlag = flags.source;
  let schema: Schema, generated: Provenance, raw: unknown = null, source: Overlay["source"];
  const at = new Date().toISOString();
  const filePath = sourceFlag ? resolvePath(sourceFlag) : prior && "kind" in prior && !flags.conn ? resolvePath(overlayDir, prior.path) : null;
  if (filePath) {
    schema = loadSchemaFile(filePath);
    generated = { dialect: "file", server: schema.server ?? null, database: schema.database, user: osUser(), at };
    source = { kind: "file", path: relative(overlayDir, filePath).replaceAll("\\", "/") };
  } else {
    const live = prior && !("kind" in prior) ? prior : null;
    const extraction = await chooseSource(flags, live, overlayDir);
    const rawCatalog = await extractCatalog(extraction.dialect, extraction.target, extraction.database);
    raw = rawCatalog;
    const { dialect, server } = extraction;
    schema = normalizeCatalog(rawCatalog, server);
    const collisions = keyCollisions(schema);
    if (collisions.length) throw new Fail(`tables with the same name in this tool's notation:\n${collisions.map((c) => `  error: ${c}`).join("\n")}\nUse a schema file (--source) that leaves one of them out.`);
    generated = { dialect, server, database: rawCatalog.database, user: osUser(), at };
    source = { dialect, server, database: rawCatalog.database, ...(extraction.path ? { path: extraction.path } : {}) };
  }
  if (codeSources?.length) source = { ...source, code: codeSources };
  const cat = new Catalog(schema);
  const previous = embedded?.snapshot ?? null;

  // Code evidence: scan, or keep the embedded evidence when any source path is missing.
  mkdirSync(paths.work, { recursive: true, mode: 0o700 }); // raw.json holds procedure and view source
  let scan: CodeScan | null = null;
  let evidence: CodeEvidence | null = null;
  let keptEmbedded = false;
  const codeNotes: string[] = [];
  if (codeSources?.length) {
    const label = (p: string) => (p.length <= 24 ? p : basename(resolvePath(overlayDir, p)));
    const roots = codeSources.map((c) => ({ root: resolvePath(overlayDir, codeSourcePath(c)), label: label(codeSourcePath(c)), exclude: codeSourceExclude(c) }));
    const missing = roots.filter((r) => !existsSync(r.root));
    if (missing.length) {
      keptEmbedded = true;
      codeNotes.push(`code path ${missing.map((r) => r.label).join(", ")} not found; kept the code evidence embedded in the page${embedded?.evidence ? "" : " (none)"}`);
    } else {
      const fresh = scanCode(schema, roots);
      const freshEvidence = codeEvidence(fresh);
      const embeddedJoins = embedded?.evidence?.codeJoins.length ?? 0;
      if (embeddedJoins && !freshEvidence.joins.length) {
        // A scan that finds nothing while the page has code joins usually means a wrong or moved code path; never drop evidence silently.
        keptEmbedded = true;
        codeNotes.push(`code scan of ${roots.map((r) => r.label).join(", ")} found no joins (${fresh.stats.files} files) but the page has ${embeddedJoins} from the last build; kept them. Check source.code, or remove it from the overlay to drop code evidence`);
      } else {
        scan = fresh;
        evidence = freshEvidence;
        writeJson(join(paths.work, "code.json"), scan);
      }
    }
  } else if (embedded?.evidence) codeNotes.push("no code sources in the overlay; code evidence from the last build is dropped");
  if (!scan) rmSync(join(paths.work, "code.json"), { force: true });

  // Overlay: draft or refresh
  let overlay: Overlay, duplicates: string[] = [], analysis: Analysis, refresh: RefreshResult | undefined, canonicalized: string[] = [];
  const removed = loaded && embedded ? removedDecisions(cat, embedded.overlay, loaded.overlay) : [];
  const docsDrafted: string[] = [];
  if (!loaded) {
    const proposals = deps.analyze(schema, { ignore: new Set(), ...(evidence ? { code: evidence } : {}) });
    const temp = new Set(proposals.temporary.flatMap((t) => t.tables));
    analysis = deps.analyze(schema, { ignore: temp, ...(evidence ? { code: evidence } : {}) });
    overlay = draftOverlay(schema, proposals, analysis, { title: flags.title ?? `${schema.database} database schema`, source });
    for (const [table, text] of Object.entries(evidence?.docs ?? {})) {
      if (overlay.tables?.[table] || !Object.values(overlay.areas).flat().includes(table)) continue;
      overlay.tables = { ...(overlay.tables ?? {}), [table]: text.replace(/\s+/g, " ").trim() };
      docsDrafted.push(table);
    }
    changes.push(`drafted a new overlay with ${Object.keys(overlay.areas).length} areas`);
  } else {
    duplicates = loaded.duplicates;
    const canon = canonicalize(cat, loaded.overlay);
    canonicalized = canon.changed;
    let current = canon.overlay;
    if (flags.title) current = { ...current, title: flags.title };
    if (JSON.stringify(current.source) !== JSON.stringify(source)) { changes.push(`source set to ${JSON.stringify(source)}`); current = { ...current, source }; }
    analysis = deps.analyze(schema, { ignore: ignoreSet(cat, current), ...(evidence ? { code: evidence } : {}) });
    refresh = refreshOverlay(cat, current, analysis);
    overlay = refresh.overlay;
    changes.push(...refresh.changes);
    if (refresh.addedTemporary.length) analysis = deps.analyze(schema, { ignore: ignoreSet(cat, overlay), ...(evidence ? { code: evidence } : {}) });
    for (const a of refresh.appended) {
      const text = evidence?.docs[a.table];
      if (!text || overlay.tables?.[a.table]) continue;
      overlay.tables = { ...(overlay.tables ?? {}), [a.table]: text.replace(/\s+/g, " ").trim() };
      docsDrafted.push(a.table);
    }
  }
  for (const t of docsDrafted) changes.push(`drafted the description of ${t} from code comments`);

  // Accepted code evidence for the page.
  const code: CodeJoinsEvidence | null = evidence
    ? { codeJoins: acceptedCodeJoins(analysis), discriminators: evidence.discriminators }
    : keptEmbedded && embedded?.evidence ? embedded.evidence : null;

  // Work dir
  const fp = fingerprint(schema);
  if (raw) writeJson(join(paths.work, "raw.json"), raw);
  writeJson(join(paths.work, "schema.json"), schema);
  writeJson(join(paths.work, "analysis.json"), analysis);
  const d = drift(previous, schema);
  writeJson(join(paths.work, "drift.json"), d);
  const meta: Meta = { baseFingerprint: embedded?.fingerprint ?? null, fingerprint: fp, generated, baseCodeFingerprint: embedded?.codeFingerprint ?? null, codeFingerprint: code ? codeFingerprint(code) : null };
  writeJson(join(paths.work, "meta.json"), { ...meta, out: paths.out });
  if (code) writeJson(join(paths.work, "evidence.json"), code);
  else rmSync(join(paths.work, "evidence.json"), { force: true });

  // Overlay file
  const text = formatOverlay(overlay);
  overlay = JSON.parse(text) as Overlay; // the payload embeds the overlay exactly as written to disk (minus why/source.code)
  const before = overlayExists ? readFileSync(paths.overlay, "utf8") : null;
  if (text !== before) {
    mkdirSync(dirname(paths.overlay), { recursive: true });
    writeFileSync(paths.overlay, text);
    if (canonicalized.length) changes.push(`rewrote ${canonicalized.length} names in catalog case`);
  }
  if (text !== before) duplicates = [];

  const check = checkOverlay(cat, overlay, duplicates);
  const names = deps.analyze(schema, { ignore: ignoreSet(cat, overlay) });
  let resolved = null;
  try { resolved = resolve(schema, overlay, names, generated, check, deps, code); } catch (e) { if (!check.errors.length) throw e; }
  const reviewPath = join(paths.work, "review.md");
  const review = buildReview({
    // Until a page has been built nothing on the sheet is settled, so a repeated prepare lists every decision again.
    mode: embedded ? mode : "fresh", schema, previous, overlay, analysis: names, check, resolved, refresh, canonicalized, renames: d.renameCandidates, changes, removed, reviewPath,
    code: scan || keptEmbedded || codeNotes.length ? { scan, analysis: evidence ? analysis : null, previous: embedded?.evidence ?? null, firstScan: !embedded?.evidence, docsDrafted, notes: codeNotes } : undefined,
  });
  writeFileSync(reviewPath, review.full);
  const footer = `work dir: ${paths.work}\noverlay: ${paths.overlay}\n`;
  if (review.count === 0) {
    const summary = buildPage({ schema, overlay, duplicates: [], generated, paths, deps, drift: d, notes: [...changes, ...codeNotes], previousOverlay: embedded?.overlay ?? null, code });
    return `STATUS: built\n${summary}${footer}`;
  }
  return `STATUS: decisions-needed (${review.count})\n${review.stdout}${footer}Edit the overlay to resolve the items above, then run: bun scripts/explorer.ts build --out ${out}\n`;
}

async function build(flags: Flags, deps: Deps): Promise<string> {
  const out = flags.out;
  if (!out) throw new UsageError("build needs --out <docs/name.html>");
  const paths = pathsFor(out);
  if (!existsSync(paths.overlay)) throw new Fail(`no overlay at ${paths.overlay}; run prepare first`);
  const { overlay, duplicates } = readOverlay(paths.overlay);
  const htmlExists = existsSync(paths.out);
  const embedded = htmlExists ? extractPayload(readFileSync(paths.out, "utf8")) : null;
  const meta = readJson<Meta>(join(paths.work, "meta.json"));
  const workSchema = join(paths.work, "schema.json");
  const embeddedFp = embedded?.fingerprint ?? null;
  const notes: string[] = [];
  const identity: Identity = {};
  let schema: Schema, generated: Provenance;
  if (meta && existsSync(workSchema) && (!htmlExists || embeddedFp === meta.baseFingerprint || embeddedFp === meta.fingerprint)) {
    schema = JSON.parse(readFileSync(workSchema, "utf8"));
    generated = meta.generated;
  } else if (embedded) {
    if (meta) notes.push("work dir stale; run prepare to re-extract");
    schema = embedded.snapshot;
    identity.schema = embedded.fingerprint;
    generated = embedded.generated;
  } else throw new Fail("no extracted schema: run prepare first");

  // Code evidence: work dir when its base matches the page, else the page's embedded evidence (never re-tiered).
  let code: CodeJoinsEvidence | null = embedded?.evidence ?? null;
  const workEvidence = readJson<CodeJoinsEvidence>(join(paths.work, "evidence.json"));
  const embeddedCodeFp = embedded?.codeFingerprint ?? null;
  const codeFresh = !!meta && (!htmlExists || embeddedCodeFp === (meta.baseCodeFingerprint ?? null) || embeddedCodeFp === (meta.codeFingerprint ?? null));
  if (meta && codeFresh) code = workEvidence; // null when prepare ran without code sources
  else if (meta?.codeFingerprint) notes.push("work dir code evidence is stale; using the page's embedded code evidence (run prepare to rescan)");
  if (code && code === embedded?.evidence) identity.code = embedded.codeFingerprint ?? undefined;
  const d = readJson<Drift>(join(paths.work, "drift.json"));
  return buildPage({ schema, overlay, duplicates, generated, paths, deps, drift: meta && schema === embedded?.snapshot ? null : d, notes, previousOverlay: embedded?.overlay ?? null, code, identity });
}

async function checkCommand(rest: string[], deps: Deps): Promise<string> {
  const file = rest[0];
  if (!file) throw new UsageError("check needs <docs/name.html>");
  const html = readFileSync(resolvePath(file), "utf8");
  const verdict = verify(html, { render: deps.render });
  const p = verdict.payload;
  if (verdict.errors.length || !p) throw new Fail(`check failed (${verdict.errors.length}):\n${verdict.errors.map((e) => `  error: ${e}`).join("\n")}`);
  return `ok ${resolvePath(file)}: ${p.counts.tables} tables/views, ${p.counts.columns} columns, ${p.areas.length} areas, ${p.refs.length} refs\n`;
}

export async function main(argv: string[]): Promise<number> {
  try {
    const { command, flags, rest, code } = parseArgs(argv);
    if (["--help", "-h", "help"].includes(command)) { process.stdout.write(`${USAGE}\n`); return 0; }
    if (!command || flags.help || !["prepare", "build", "check"].includes(command)) {
      process.stdout.write(`${USAGE}\n`);
      return command && !flags.help ? 2 : 0;
    }
    const deps = await loadDeps();
    const text = command === "prepare" ? await prepare(flags, code, deps) : command === "build" ? await build(flags, deps) : await checkCommand(rest, deps);
    process.stdout.write(text);
    return 0;
  } catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`${e.message}\n${USAGE}\n`); return 2; }
    if (e instanceof Fail || e instanceof SqlgoError) { process.stderr.write(`error: ${e.message}\n`); return 1; }
    if (e instanceof Error && typeof (e as NodeJS.ErrnoException).code === "string" && "syscall" in e) { process.stderr.write(`error: ${e.message}\n`); return 1; } // missing, unreadable, or misplaced file
    throw e;
  }
}

if (import.meta.main) process.exitCode = await main(Bun.argv.slice(2));
