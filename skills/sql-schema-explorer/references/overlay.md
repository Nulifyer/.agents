# Overlay reference

`<name>.overlay.json` sits next to the HTML and holds every model decision. `prepare` drafts it (fresh), prunes and appends to it (refresh), rewrites names in catalog case, and reports each change. `build` validates it and never edits it.

## Fields

| Field | Shape | Meaning |
|---|---|---|
| `version` | `1` | Required. |
| `title` | string | Page title and heading. |
| `source` | `{dialect, server, database, path?, code?}` or `{kind:"file", path, code?}` | Where the schema came from. `prepare` sets it. `path` is the schema file or SQLite file, relative to the overlay. `server` includes the port when it is not the engine default. No connection names or credentials. `code`: code roots scanned for joins, `["..", {"path": "../src", "exclude": [".old/**"]}]`, relative to the overlay, set by `prepare --code <dir> [--code-exclude <glob>]` and reused on refresh. Never embedded in the page. |
| `include` | `{views: bool}` | `false` hides all views. Default `true`. |
| `exclude` | names/globs | Hard omission (tables and views). Never pre-filled. The page source keeps only the name of an excluded table, plus key columns that other tables' foreign keys reference. |
| `temporary` | names/globs | Tables shown in the automatic `Temporary data` area (collapsed, tagged). Pre-filled from staging/import/backup/legacy name patterns. Tables only. |
| `areas` | `{area: [names/globs]}` | Key order = sidebar order. List the area's main table first: it stays on top, and the rest of the area is shown alphabetically (case-insensitive). Globs match tables only. |
| `tables` | `{Table: "one sentence"}` | Descriptions. Fallback: the database's table comment. |
| `notes` | `{"Table.column": "text"}` | Column notes. Fallback: the database's column comment. |
| `joinRules` | `[{match: "<tableGlob>.<columnGlob>", to: "Table.column" \| null}]` | First matching rule decides a column with no `joins` key. `null` rejects module and name guesses only; it never hides `fk`, `confirmed`, or `code` refs. A catch-all `null` rule (`*.*`) hides every inferred join; reject specific columns or tables instead. |
| `joins` | `{"Table.column": spec \| null}` | `null` rejects anything except a declared FK, forever (also code evidence; the sheet lists that as a conflict). Spec: `{to: ["T.c", ...], by?: "discriminator column", when?: "value" \| {"T.c": "value"}, with?: {"companion column": "target column"}, why?: "short reason"}`. Several targets = polymorphic and need `by`. A string `when` needs exactly one target. `with` makes a composite join (e.g. `"Shipments.order_no": {"to": ["Orders.order_no"], "with": {"region": "region"}}`) and needs exactly one target. `why` records the evidence for a judged join; it never reaches the page. |
| `map` | `{rows: [[Table, ...], ...], labels?: {"T.c": "label"}, hide?: ["T.c"]}` | 1-3 rows of up to 6 tables. Layout is automatic. `labels` overrides an edge label; `hide` drops an edge. |

Automatic areas, after the model areas: `Views` (every included view not listed in an area), then `Temporary data`. Both names are reserved.

## Names and globs

- Write tables as `Table`, or `schema.Table` outside the default schema. A column reference is `<table>.<column>`; the last dot separates the column.
- Names match case-insensitively when the database collation is case-insensitive. `prepare` rewrites them to catalog case.
- A glob may put `*` only at the start or end of each dot-separated segment: `Order_*`, `*_bak`, `*.created_by`, `Public_*.created_by`.

## Precedence

- Table placement: `exclude` > `temporary` > explicit area name > area glob.
- Reference for a column: declared foreign key (`fk`; a composite FK is one ref with companions) > `joins` key (`confirmed`, or `null` = rejected) > first matching non-null `joinRules` entry (`confirmed`) > code evidence (`code`) > null `joinRules` entry (rejects the rest) > module and name guesses. High and medium guesses render as `inferred` (tagged). Low, ambiguous, and polymorphic guesses are not drawn until confirmed. `code` refs look like confirmed refs on the page.
- When a `joins` key or non-null rule overrides a code ref with another target (or `null`), the sheet lists a conflict; the overlay still wins. When it confirms the same target, the code's composite companions are kept.
- Views get references only from `joins` or code, never from guesses.

## Code evidence

- `prepare --code <dir>` scans SQL files, SQL strings in code, ORM models, migrations, and query builders ([sources.md](sources.md) lists them). Facts (accepted high/medium joins, composites, discriminator values) apply without overlay entries. The sheet section "From code" lists only what needs a decision: low pairs, conflicts, tables the code never uses, and file counts per directory on the first scan (exclude legacy copies with `--code-exclude`). Each item cites one `path:line` to open when unsure. Low and ambiguous name guesses under "Joins to decide" cite a line that uses the column, and polymorphic columns list the tables that models point them at.
- "Possible links" holds leads, not decisions. `stated`: a model or migration states the relationship, but its columns are not in the database (renamed, or created by a migration that has not run). `open`: a reference-like column with no known target, with the lines that say most about it. Open the lines and add a `joins` entry when they show the target; otherwise ignore the lead. The complete lists are `unmatched` and `mentions` in `code.json` in the work dir.
- Decide a listed item only with evidence: code or a module that joins or compares the columns, or documentation. Matching names or types are not evidence. Otherwise leave it undecided and report it. Record the evidence in `why`.
- The page embeds accepted code evidence without paths. If a `source.code` path is missing on this machine, `prepare` keeps the page's embedded evidence and warns.

## Errors (block `build`)

- JSON parse error (line, column); unknown field; wrong field type; `version` not 1.
- Unknown table or column in `areas`, `exclude`, `temporary`, `tables`, `notes`, `joins` keys, `joins.*.to`, `joins.*.by`, `joinRules.to`, `map.rows`, `map.labels`, `map.hide` (with a "did you mean" hint).
- A table (not excluded or temporary) in no area, or listed explicitly in two areas.
- A table name listed explicitly in both `exclude` and an area.
- A table matched by globs of two areas without an explicit listing.
- Invalid glob (`*` inside a segment; `joinRules.match` without a `.`).
- Duplicate area name (also case-only duplicates); area written as `[]`; area named `Views` or `Temporary data`.
- Polymorphic join (several targets) without `by`; `by` not a column of the table; `when` key not in `to`; string `when` with several targets; empty `to`; `with` with several targets or naming a column that does not exist on either side; newline in `why`; malformed `source.code`.
- Map node unknown, excluded, or listed twice.
- Newline in a description or note (`<` and other characters are escaped, not rejected).
- A title, description, note, or map label that looks like a source file path, such as `src/Orders.cs`. When the text comes from a database comment, write your own in `tables` or `notes`.

## Warnings (do not block)

- Glob matching nothing; area with no tables after the rules (not shown); explicit listing overridden by `exclude` or `temporary`; view listed while `include.views` is false.
- More than 12 areas; an area with 1 table; an `Other` area.
- Entity table without a description.
- Confirmed join whose column type family (numeric, string, uuid) differs from the target.
- Overlay join that contradicts a declared foreign key (the foreign key is shown).
- A `joinRules` entry with `to: null` that matches every column (`*.*`) or rejects more than half of the script's join guesses, and, once, all `to: null` rules that together reject more than half (with the top rules). Guesses on columns with a `joins` key or a declared FK do not count. Shown first in the sheet's joins section.
- Decisions removed since the last build: descriptions, notes, `joins` keys (including `null`), `joinRules`, areas, `temporary`/`exclude` entries, or map nodes that the overlay embedded in the current page had and the overlay on disk lacks, while their tables or columns still exist. Usually the overlay was rewritten instead of edited; restore them from the page's embedded overlay or confirm the removal. Listed in the sheet (one item) and the build summary. Decisions for objects that left the schema are pruned silently.
- Inferred medium guess whose note names another table or says there is no relationship.
- Map row longer than 6, more than 3 rows, or a map node with no join to another map node.

## Refresh behavior (`prepare` on an existing overlay)

- Until the first successful `build`, a repeated `prepare` keeps your overlay edits and lists every decision again, including ones you already made.
- Pruned and reported: removed tables and columns in every field; joins and rules whose target vanished; map nodes that vanished; areas left empty by pruning.
- New tables: matched by an area glob, they stay there. Matching a proposed temporary pattern, the pattern is added. Otherwise they are appended to the area holding most of their proposed family, then join neighbours, else `Other`; medium and low placements appear on the sheet.
- The sheet then lists only new items: new placements, new temporary patterns, new low/ambiguous/polymorphic joins, rename candidates, broken references, new tables without descriptions.
