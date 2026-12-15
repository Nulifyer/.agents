// Shared types for sql-schema-explorer.

declare module "bun" {
  interface Env {
    SQL_SCHEMA_EXPLORER_DEPS?: string;
    SQL_SCHEMA_EXPLORER_TMP?: string;
    SQLGO_BIN?: string;
    USERNAME?: string;
    USER?: string;
  }
}

export type Dialect = "mssql" | "postgres" | "mysql" | "sqlite" | "file";
/** Engines with live extraction. */
export type LiveDialect = Exclude<Dialect, "file">;
export type Tier = "high" | "medium" | "low";

/** "Table" in the default schema, else "schema.Table". Column refs are "<table key>.<column>". */
export type TableKey = string;
export type ColumnKey = string;

export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
  identity?: true;
  pk?: true;
  default?: string;
  comment?: string;
}

export interface SchemaTable {
  schema: string;
  name: string;
  kind: "table" | "view";
  comment?: string;
  primaryKey: string[];
  unique: string[][];
  columns: SchemaColumn[];
  foreignKeys: { columns: string[]; table: TableKey; refColumns: string[] }[];
}

export interface Provenance {
  dialect: Dialect;
  server: string | null;
  database: string;
  user: string;
  at: string; // ISO 8601, captured at extraction time
}

/** schema@1: dialect-neutral, also the hand-fill format for non-DB sources. Never contains module text or row data. */
export interface Schema {
  format: "schema-explorer/schema@1";
  dialect: Dialect;
  server: string | null;
  database: string;
  defaultSchema: string;
  caseSensitive: boolean;
  tables: SchemaTable[];
  moduleJoins: { from: ColumnKey; to: ColumnKey; module: string }[];
  discriminators: Record<ColumnKey, string[]>;
}

export type AreaKind = "entity" | "junction" | "lookup";

/** Script proposals. Produced by analyze(); never committed. */
export interface Analysis {
  kinds: Record<TableKey, AreaKind>;
  temporary: { pattern: string; tables: TableKey[]; reason?: "name" | "unused" }[];
  areas: { name: string; tables: { name: TableKey; tier: Tier; rule: string }[] }[];
  joins: {
    from: ColumnKey;
    to: ColumnKey[];
    tier: Tier;
    rule: string;
    evidence: ("name" | "module" | "fk" | "code" | "type-mismatch")[];
    /** Composite companions: [from column, to column]. Requires exactly one `to`. */
    with?: [string, string][];
  }[];
  polymorphic: { column: ColumnKey; by: string | null; values?: string[] }[];
  mapRows: TableKey[][];
  linkDescriptions: Record<TableKey, string>;
}

/** Scanner output without source sites. Paths never leave the work dir. */
export interface CodeEvidence {
  joins: { from: ColumnKey[]; to: ColumnKey[]; source: "sql" | "orm"; statements: number; tier?: Exclude<Tier, "low">; with?: [string, string][] }[];
  discriminators: Record<ColumnKey, string[]>;
  usage: Record<TableKey, number>;
  docs: Record<TableKey, string>;
}

export interface AnalyzeOptions {
  /** Tables removed from categorization and map inputs (temporary, excluded). Joins are still guessed for them. */
  ignore: Set<TableKey>;
  /** Accepted code evidence, when the scanner ran or the payload embeds it. */
  code?: CodeEvidence;
}

export type JoinSpec =
  | null
  | {
      to: ColumnKey[];
      by?: string;
      when?: string | Record<ColumnKey, string>;
      /** Composite companions: from column -> to column. Requires exactly one `to`. */
      with?: Record<string, string>;
      /** Overlay-only reasoning; never embedded in the payload. */
      why?: string;
    };

export type CodeSource = string | { path: string; exclude?: string[] };

/** <name>.overlay.json, committed, model-owned. */
export interface Overlay {
  version: 1;
  title: string;
  source:
    | { dialect: LiveDialect; server: string | null; database: string; /** SQLite file, relative to the overlay. */ path?: string; code?: CodeSource[] }
    | { kind: "file"; path: string; code?: CodeSource[] };
  include?: { views?: boolean };
  exclude?: string[];
  temporary?: string[];
  areas: Record<string, string[]>;
  tables?: Record<TableKey, string>;
  notes?: Record<ColumnKey, string>;
  joinRules?: { match: string; to: ColumnKey | null }[];
  joins?: Record<ColumnKey, JoinSpec>;
  map?: { rows: TableKey[][]; labels?: Record<ColumnKey, string>; hide?: ColumnKey[] };
}

export type RefKind = "fk" | "confirmed" | "code" | "inferred";

export interface Ref {
  from: [TableKey, string];
  to: [TableKey, string][];
  kind: RefKind;
  poly?: true;
  by?: string;
  when?: Record<string, string>; // target "T.c" -> discriminator value
  /** Composite companions: [from column, to column]; only with a single target. */
  with?: [string, string][];
}

export interface MapLayout {
  viewBox: [number, number];
  nodes: { table: TableKey; x: number; y: number; w: number }[];
  /** hideLabel: the label is drawn by another edge of the same bundle or table pair. */
  edges: { from: TableKey; to: TableKey; label: string; poly: boolean; d: string; lx: number; ly: number; hideLabel?: true }[];
  paths: TableKey[][];
}

export interface PayloadTable {
  name: TableKey;
  area: string;
  kind: "table" | "view";
  temporary?: true;
  description: string;
  pk: string[];
  /** [name, type, nullable 0|1, note] */
  columns: [string, string, 0 | 1, string][];
}

export interface Payload {
  format: "schema-explorer/payload@1";
  title: string;
  generated: Provenance;
  fingerprint: string;
  overlay: Overlay;
  snapshot: Schema;
  areas: { name: string; tables: TableKey[]; auto?: "views" | "temporary" }[];
  tables: PayloadTable[];
  refs: Ref[];
  map: MapLayout;
  counts: { tables: number; columns: number };
  /** Accepted code evidence without sites, so build can run without the work dir. */
  evidence?: { codeJoins: { from: ColumnKey[]; to: ColumnKey[]; with?: [string, string][]; tier: Exclude<Tier, "low"> }[]; discriminators: Record<ColumnKey, string[]> };
  /** sha1 of accepted code evidence; null when no code was scanned. */
  codeFingerprint?: string | null;
}

/** Module boundaries (implementations live in scripts/lib). */
export interface AnalyzeModule { analyze(schema: Schema, opts: AnalyzeOptions): Analysis }
export interface LayoutModule {
  layoutMap(rows: TableKey[][], refs: Ref[], opts: { labels?: Record<ColumnKey, string>; hide?: ColumnKey[] }): MapLayout;
}
export interface RenderModule { render(payload: Payload): string }
