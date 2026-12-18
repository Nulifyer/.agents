---
name: sql-schema-explorer
description: Use when building or refreshing a static HTML explorer, diagram, report, or layout of a SQL database schema or a repository's data model. Do not use for running queries or exporting data (sqlgo), value-free structure listings (schema-peek), or Mermaid or image ERDs.
compatibility: Requires Bun. Live extraction from SQL Server, PostgreSQL, MySQL, MariaDB, or SQLite requires the sqlgo CLI, plus a saved connection for the server engines. Other engines use a hand-filled schema JSON file.
---

# SQL schema explorer

Produces one self-contained HTML page (sidebar areas, fzf search, joins map, table details, light/dark theme) plus a committed overlay that holds every model decision. Scripts do extraction, analysis, rendering, and checks. The model only makes judgment calls in the overlay.

Run scripts from this skill directory with `bun scripts/explorer.ts`, and pass absolute paths to `--out`, `--source`, and `--code`; relative paths resolve against the working directory. Unless the user names a location, write the page to `docs/<name>.html` in the target repository; `docs/<name>.overlay.json` goes beside it.

## Workflow

1. **Prepare.**
   - Live SQL Server, PostgreSQL, MySQL, or MariaDB: `bun scripts/explorer.ts prepare --out <repo>/docs/<name>.html --conn <sqlgo connection> --database <db> [--code <repo root> [--code-exclude "<glob>"]]`. The engine comes from the connection. A PostgreSQL connection must already open `<db>`.
   - SQLite: the same command with `--database <absolute path to the file>` and no `--conn`. The file is opened read-only.
   - Pass `--code` with the repository root whenever the page lives in a code repository: SQL in files and strings, ORM models, migrations, and query builders (.NET, JavaScript and TypeScript, Python, Java and Kotlin, PHP, Ruby, Go, Rust) supply the joins that undeclared keys hide. If the first scan lists legacy or copied folders, run the same `prepare` again with `--code-exclude` before editing the overlay. The setting is stored in the overlay for refreshes. Read [references/sources.md](references/sources.md) when you pass `--code`; it lists what the scanner reads and skips.
   - Refresh: `bun scripts/explorer.ts prepare --out <repo>/docs/<name>.html` (source and code roots come from the overlay; the connection is found by matching the server and any non-default port, or pass `--conn`).
   - No connection, or another engine such as Oracle: write a `schema@1` file as described in [references/sources.md](references/sources.md), then `prepare --source <file> --out ...`.
   - The first output line is `STATUS: built` (done; skip to step 4) or `STATUS: decisions-needed (N)`. `--title` sets the page title.
   - `prepare` refuses to overwrite an existing page that it did not generate unless an overlay already sits beside it or `--force` is passed. Back up such a page first.
2. **Decide.** On a fresh build, read [references/overlay.md](references/overlay.md) first; it defines every field and which decision wins. Read the review sheet that `prepare` printed (full copy in `review.md` in the work dir it prints). Make one edit to the overlay that covers every listed item:
   - Areas: merge, rename, and order proposed areas by data domain; move tables marked medium or low when they belong elsewhere. List each area's main table first; the page shows the rest alphabetically. Keep prefix globs such as `Order_*` so future tables file themselves.
   - Temporary data: keep or adjust the proposed `temporary` globs for staging, import, backup, and legacy tables.
   - Joins: confirm or reject listed guesses (`null` rejects), give targets, `by`, and `when` values for polymorphic columns, and add joins the names do not reveal. Use one `joinRules` entry for a repeated pattern such as audit columns. Never reject everything with a catch-all rule; give multi-column joins a `with` companion.
   - Possible links: optional leads that do not count as decisions. Open the cited lines; add a `joins` entry when they show the target, and skip the rest.
   - Words: one-sentence descriptions for entity tables in the user's domain terms; notes only where a column's meaning or values are not obvious.
   - Map: 1 to 3 rows of up to 6 tables that show the main join paths. Put a heavily referenced table in the middle of its row and the tables that point at it beside it or directly below it; the layout bundles and reorders to limit crossings, but a smaller, focused map reads better than one that shows every join.
   - On refresh, change only listed items. Read [references/overlay.md](references/overlay.md) when the edit adds a join, a join rule, or a map row, or when `build` reports an error.
   - Always edit the existing overlay; never rewrite it from scratch. `prepare` and `build` report decisions that disappeared since the last build; restore them unless the user asked for the change.
3. **Build.** `bun scripts/explorer.ts build --out <repo>/docs/<name>.html`. Fix every error it reports in the overlay and build again. Warnings do not block; resolve the ones that affect what the user will see.
4. **Report.** Give the user the HTML and overlay paths, the build summary (tables, columns, areas, temporary and excluded tables, joins by kind, warnings), the source and extraction time, and any judgment calls they should review. `build` verifies the page data, not how the page looks; offer a browser check when a preview tool is available.

## Rules

- Scripts establish facts (catalog structure, declared keys, joins parsed from code or views). Apply them; do not second-guess them without contradicting evidence.
- Fill the gaps the review sheet lists with judgment and evidence. Use any read-only means: search and read the repository (dynamic SQL, app-side comparisons, stored procedures, docs, tests) and read-only catalog queries. Reading table rows needs the user's permission. Decide a join only when a code path or module joins or compares the two columns, or documentation states the relationship; matching names or types alone are not evidence. The scan already searched the code: per item, open the cited sites first, and run at most two targeted searches when they do not settle it. If it stays open, leave it undecided and tell the user what was checked. Never invent joins to complete the map. Record the evidence in the join's `why`; it stays out of the page.
- Extraction reads catalog metadata only. Never query table rows without permission, and never put credentials in commands, files, or replies.
- Do not edit the generated HTML. All changes go through the overlay and `build`.
- The page and the overlay contain the database server name, or the relative path of a SQLite file. The page also shows the operating-system user who extracted the schema, and its source holds every table and column name, database comments, and the names of procedures that supplied joins. For excluded tables it keeps only the name, plus key columns that other tables reference. Tell the user before committing or sharing these files, and wait for approval when the repository or audience is public.
- Commit only the HTML and the overlay (plus the hand-filled schema file for file sources). Work files live in the OS temp directory.
- If sqlgo is missing, or no saved connection reaches the server, say so and offer the file-source path. Do not install tools unless the user asks.
