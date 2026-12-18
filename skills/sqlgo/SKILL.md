---
name: sqlgo
description: Use when running a SQL query or exporting its results, on a database connection or a local SQLite, CSV, TSV or JSONL file, or when managing sqlgo connections, history, or SSH settings. Use schema-peek when only value-free structure is needed.
compatibility: Requires the sqlgo CLI. Database connections may also require network access, credentials, SSH configuration, or local drivers supported by sqlgo.
---

# sqlgo

Use sqlgo's non-interactive verbs for agent work. A bare `sqlgo`, `sqlgo edit`, and `sqlgo open` without a query start the TUI.

Use the `schema-peek` skill instead when structure alone answers the task or protected values must stay out of model context.

Check the installed command before relying on remembered flags:

```bash
sqlgo --version
sqlgo help <verb>
```

This skill was checked against v0.10.0. `sqlgo update --check` reports a newer release; `sqlgo update` replaces the binary. Do not install or update sqlgo unless the user asks. If it is missing, report that.

## Choose the verb

| Task | Verb |
|---|---|
| Inspect or run SQL and return results | `exec` |
| Create a result file | `export` |
| Query local SQLite, CSV, TSV, or JSONL | `open` |
| List, inspect, test, import, export, add, update, or remove saved connections | `conns` |
| List, search, or clear stored query history | `history` |

Use one query source: `-q`, `-f`, or stdin. Prefer `--format jsonl` for model parsing and pipelines, `table` or `markdown` for a short human-facing result, and `export` for large output.

For initial inspection, set both a timeout and row cap:

```bash
sqlgo exec -c <connection> -q '<read-only SQL>' --format jsonl --max-rows 200 --timeout 30s
sqlgo open --format jsonl --max-rows 200 -q '<read-only SQL>' <file> [file...]
```

`open` flags must come before its file arguments. Flat files load into temporary SQLite tables named from their filenames, with other characters in table and column names replaced by `_` (`my-data 1.csv` becomes `my_data_1`). Opening a SQLite database accesses that database directly, so mutations change the source file. To rule that out, use `exec --dsn 'sqlite:///<absolute path>?mode=ro'`, after checking that the file exists: a mistyped DSN path creates an empty database. On Linux and macOS the absolute path adds a fourth slash. Do not use this form for a path that contains `?`, `#`, or `%`; it opens a different file.

## Send one statement per call

- PostgreSQL and MySQL reject a batch such as `select 1; select 2`. SQLite accepts it, exits 0, and can silently skip statements or return only the last result. SQL Server runs batches, but `GO` is not supported.
- `--continue-on-error` splits a batch and runs each statement, but it also continues after a failure. Use it for several independent read-only queries, not for dependent changes.
- Explicit `BEGIN` and `COMMIT` therefore work only on SQL Server. On other engines, put related changes in one atomic statement, or tell the user that sqlgo cannot run them as one transaction. After a change, verify the result with a separate query.

## Read the output

- `jsonl` and `json` print every value as a string and NULL as an empty string. Select `col IS NULL` when the difference matters.
- The exit code is the status: 0 ok, 1 usage, 2 connection, 3 query error, 4 refused as unsafe, 5 row cap.
- Exit code 5 means the result reached `--max-rows`. Keep the rows and label them possibly truncated; a result with exactly that many rows also exits 5. The cap covers all results of the call together.
- A failed `-o` write or `export` leaves an existing output file unchanged. An `export` that hits the row cap still replaces it with the partial result.

## Safety

- Start with read-only SQL unless the user requested a mutation. Add a narrow `LIMIT` when the database supports it.
- Treat `--allow-unsafe` as a guard override, not a read-only mode. Use it only when the user intends the exact destructive statement. sqlgo guards only `UPDATE` or `DELETE` without `WHERE`, `TRUNCATE`, and `DROP` of a table, schema, or database. Everything else runs without the flag, including `DROP VIEW`, `DROP INDEX`, `ALTER TABLE ... DROP COLUMN`, and `DELETE ... WHERE 1=1`.
- sqlgo never adds a transaction, so a completed statement cannot be rolled back.
- Adding, changing, importing, or removing connections, clearing history, exports that overwrite a file, and database mutations all change state. Perform them only when the request includes that change.

## Credentials and connections

Prefer a saved connection with `-c NAME`. Credentials embedded in `--dsn` can appear in logs and process listings. When a password must be supplied, use `--password-stdin` or sqlgo's saved keyring entry. Do not print, persist, or repeat secrets in the response.

Do not pipe both a password and SQL through the same stdin. Put the query in `-q` or `-f` when using `--password-stdin`.

`sqlgo help conns` lists only the subcommands. Run `sqlgo conns add <name> --help` for the connection and SSH flags, which `set` shares. `set` needs `--driver` every time, changes only the fields you pass, and fails when the connection does not exist.

Passwords go to the OS keyring, even when the sqlgo profile is redirected. If the keyring is unavailable, sqlgo refuses to save; `--keyring=false` stores the password in plaintext, so use it only with the user's approval.

Key-file SSH authentication is preferred. sqlgo checks host keys through `known_hosts` and does not use `ssh-agent`. Report an unknown or changed host key to the user instead of editing `known_hosts`.

## Completion

Report the connection or local files used without exposing credentials, the query scope, output format, row truncation, and output path when one was created. Distinguish a database error from sqlgo's safety refusal or row cap.
