---
name: schema-peek
description: Use to list fields and types, API operations, or tables, columns and keys without printing values. Reads JSON, YAML, XML, CSV, .env, XLSX, Parquet, OpenAPI, GraphQL, protobuf, SQL schema files and dumps, SQLite, PostgreSQL, MySQL, MariaDB and SQL Server. Do not use for source code or binaries.
compatibility: Requires Bun. Run bun run setup once at the repository root. SQL Server needs sqlgo or sqlcmd, and --conn needs sqlgo.
---

# Schema peek

Run from this skill's directory:

```bash
bun scripts/schema-peek.ts <file> [-s <path|table>] [-o <tokens>]
bun scripts/schema-peek.ts - <name.ext>       # stdin
bun scripts/schema-peek.ts --url-env VAR      # database server
bun scripts/schema-peek.ts --conn NAME        # sqlgo connection
```

For a server, the user puts a `postgres://`, `mysql://`, `mariadb://` or `sqlserver://` URL in an environment variable. Never print that variable. A URL with a password as an argument is refused, so pass it with `--url-env` or use `--conn`. If MySQL 8 rejects the login, add `?sslmode=require`. Don't assume sqlgo is installed.

For JSON or YAML, use this skill to list fields and types without values, and `code-symbol-search` to get key line ranges for editing.

`--as json` (or `data`, `api`, `database`, `sql`, another format) names the format when the extension does not. `--no-header` reads a CSV or TSV whose first row is data.

Output starts with `format access`, then one indented node per line. `name: type` is a field or column, `?` optional, `:12` a line, `A1:C9` cells. `[more]`: nodes did not fit. Raise `-o`, or describe one part with `-s`. `[incomplete]`: parsing stopped early.

`-s` describes one part of a file, named by the printed names that lead to it joined with dots, such as `data.orders.sku` or `Response.Patient.@id`. Quote a name that holds a dot: `"/v1.2/users".GET`. For a database or SQL file, `-s` names a table or view. [select.md](references/select.md) has the rest of the syntax.

`observed` access means values were read locally but not printed. Never call it metadata-only.

If values, names or credentials are protected, read [privacy.md](references/privacy.md) first.
