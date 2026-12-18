# Privacy

Use this when the model may see structure but not record, secret, patient, customer or other protected values.

## Choose the access before running anything

The first output line names the access the local process used. The model context is the boundary. A local process may read values to infer structure, but it never prints them.

- `declared` reads a contract: OpenAPI, JSON Schema, GraphQL, protobuf, a SQL schema file.
- `metadata` reads catalogs and package metadata: database catalogs, XLSX workbook parts, Parquet footers. It never reads rows or cells. A Parquet footer's column statistics and key-value values are skipped without being decoded.
- `observed` reads values locally and prints only structure: JSON, YAML, XML, CSV, .env, and a SQL dump, whose INSERT and COPY rows are passed over to find the next statement.

Prefer `declared` or `metadata` when either answers the question. An OpenAPI file is safer than a live response, and a catalog is safer than a query result. Never describe `observed` output as metadata-only. If no process may read the values, use only declared or metadata inputs.

Pass the access the user allowed as `--access`. The script then refuses any input that needs broader access. To pick a parser it reads the first 4 KB of a local file and prints none of it. `--access declared` skips even that read. Under `--access declared` or `metadata`, a SQL file stops with an error at its first data row.

## Names

`--names hash` prints stable 10-character hashes for field, column, table and key names. `--names omit` drops them. Use these when the names themselves are protected, such as columns named after patients.

Line numbers, byte ranges, cell ranges and types stay visible in every mode.

Under `--names hash`, `-s` matches only the hashes the output prints, and its `path=` and errors show hashes too. An `-s` error lists the names where the path stopped matching, never values.

## What is never printed

Record and cell values, examples, enum literals, defaults, check expressions, statistics, row counts, and comments.

## Database credentials

Pass a server URL with `--url-env VAR` so the password stays out of the command line and the model context. A URL with a password given as an argument is refused before anything runs. Errors replace the URL, host, user and password with `<redacted>`. With sqlgo installed, `--conn NAME` uses a saved connection instead. Each run sends one catalog query and never selects rows.

## Working on protected data

1. Map the contract, catalog or payload structure with this skill.
2. Write the script, query or migration from that structure.
3. Test it on synthetic fixtures whose values are safe to show.
4. If the user allows running it on real data, write results to a file the user reviews. Do not print, open or summarize that file. Report its path and the checks that ran.

State which parts were checked from structure alone and which depend on values you did not see.
