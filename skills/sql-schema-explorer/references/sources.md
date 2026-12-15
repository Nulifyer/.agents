# Sources

Read this when you pass `--code`, when a live extraction looks incomplete, or when there is no live source and you must write the schema file by hand.

## Hand-filled schema@1 file

Write the schema as JSON, then run `prepare --source <file> --out <docs/name.html>`. `prepare` validates it like an extract and lists every problem with its path. Commit this file next to the overlay; it is the only copy of the schema.

```json
{
  "format": "schema-explorer/schema@1",
  "dialect": "file",
  "server": null,
  "database": "AppDb",
  "defaultSchema": "dbo",
  "caseSensitive": false,
  "tables": [
    {
      "schema": "dbo", "name": "Orders", "kind": "table",
      "comment": "optional table description",
      "primaryKey": ["Id"],
      "unique": [["Number"]],
      "columns": [
        {"name": "Id", "type": "int", "nullable": false, "identity": true, "pk": true},
        {"name": "CustomerId", "type": "int", "nullable": false},
        {"name": "Number", "type": "nvarchar(20)", "nullable": false, "comment": "optional note"}
      ],
      "foreignKeys": [{"columns": ["CustomerId"], "table": "Customers", "refColumns": ["Id"]}]
    }
  ],
  "moduleJoins": [],
  "discriminators": {}
}
```

Rules:
- `moduleJoins` entries, when you have any, are `{"from": "Table.column", "to": "Table.column", "module": "name"}`.
- Every field shown is required except `comment`, `identity`, `pk`, and `default`. Use empty arrays and `{}` rather than omitting them. Unknown fields are errors.
- `kind` is `table` or `view`. `foreignKeys[].table` uses the table key: `Name` in `defaultSchema`, else `schema.Name`.
- Only declared constraints go in `primaryKey`, `unique`, and `foreignKeys`. Put relationships that are not declared in the overlay `joins` after `prepare`, not here.
- `caseSensitive`: `false` unless the database compares identifiers case-sensitively.
- Never include row data, connection strings, or credentials.

## Filling it from code or DDL

- **EF Core:** one table per `DbSet<T>` or `[Table]`/`ToTable` mapping. Columns from mapped properties (`[Column]`, `HasColumnName`). Keys from `[Key]`/`HasKey`. Declared foreign keys only where the migrations or the model snapshot create a `FOREIGN KEY`; navigation properties without one become overlay joins. Use the store type from migrations (`nvarchar(255)`), else the CLR type (`string`, `int?` → `nullable: true`); the page then labels the column "Type" instead of "SQL type".
- **DDL scripts:** one table per `CREATE TABLE`, constraints from `PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY ... REFERENCES`. Apply later `ALTER TABLE` statements.
- **Docs only:** fill what is documented and say so in the report.
- Joins that the code shows but the database does not declare stay out of the file: pass the code root with `prepare --source <file> --code <repo>` and the scanner adds them as code evidence.

## What `--code` reads

The scanner reads text only; it compiles and runs nothing. A relationship counts only when its tables and columns exist in the database, so wrong readings drop out.

| Source | What is read |
| --- | --- |
| SQL | `.sql` files (including `CREATE`/`ALTER TABLE` foreign keys and dbt `ref`/`source`), and SQL in strings of any language below: Dapper, ADO.NET, JDBC, sqlx, template literals, heredocs, notebooks, MyBatis mapper XML. Strings built with `+`, `+=`, `StringBuilder`, or an array of lines are joined first. |
| .NET | Entity Framework (attributes, conventions, fluent mapping, configuration classes, snapshots, migrations), LINQ joins, SqlLinqer, linq2db, ServiceStack.OrmLite, NHibernate, FluentMigrator, SqlKata, LINQ to SQL `.dbml` |
| JavaScript, TypeScript | Prisma, Drizzle, TypeORM, MikroORM, Sequelize, sequelize-typescript, Objection, Knex, Kysely |
| Python | SQLAlchemy, SQLModel, Alembic, Django, Peewee |
| Java, Kotlin | JPA, Hibernate XML, Exposed, jOOQ |
| PHP | Eloquent, Laravel migrations and query builder, Doctrine |
| Ruby | Active Record, Rails migrations and `schema.rb` |
| Go, Rust | GORM, Bun, xorm joins, Diesel, SeaORM |
| Other | dbdiagram `.dbml`; SQL strings in VB, F#, Scala, Groovy, Swift, Dart, C, C++, R, Elixir, Perl, PowerShell, and shell scripts |

- Names without an explicit mapping are matched by convention: `OrderLine` to `order_lines` or `tblOrderLine`, `customerId` to `customer_id`. A name that fits two tables is left out.
- Not read: names built at run time, relationships that only exist in application logic, GraphQL or OpenAPI schemas, and ORMs outside this list. Their reference-like columns appear as `open` leads in the review sheet.
- Skipped: `.git .svn node_modules bin obj dist build target vendor .vs .idea .gradle .next .nuxt .venv venv site-packages __pycache__ coverage wwwroot/lib`, NuGet `packages` folders, `*.min.*`, other XML, files over 1 MB, and binary or undecodable files (UTF-8 and UTF-16 with BOM are decoded). Never opened: `*.config`, `appsettings*.json`, `.env*`, key and certificate files, and names containing `secret`, `credential`, or `connectionstring`.
- Copies count once: statements are compared after normalizing whitespace, case, and aliases. Exclude legacy copies anyway (`--code-exclude ".old/**"`) so their joins do not count as current evidence.
- Paths and line numbers stay in the work dir (`code.json`); the page never contains them.

## What live extraction reads

sqlgo runs one read-only catalog query set per engine. No table rows are read.

| Engine | Works through | Details |
| --- | --- | --- |
| SQL Server, Azure SQL | `--conn` + `--database` | Comments come from `MS_Description`. |
| PostgreSQL | a connection that opens `--database` | Lists every schema except the system ones. Partitions are folded into their parent table. Drivers for Supabase, Neon, TimescaleDB, CockroachDB, and YugabyteDB use the same queries but are untested. |
| MySQL, MariaDB | `--conn` + `--database` | The database is the only schema. Foreign keys to other databases are left out. |
| SQLite | `--database <file>` | The file must exist. Paths that contain `?`, `#`, or `%` are refused; use a copy under another name. SQLite has no comments. Attached databases are not read. |

Only unique indexes on whole columns count as keys; partial, expression, and prefix indexes do not. SQL Server and MySQL hide tables and procedure bodies that the login has no rights to, and the page then lacks them. Tell the user when the result looks incomplete.

## Other engines

Oracle, Sybase, Firebird, Redshift, Snowflake, and the rest need a hand-filled file. Fill it from the engine's catalog views, such as `ALL_TAB_COLUMNS` and `ALL_CONSTRAINTS` in Oracle, or `sysobjects`, `syscolumns`, `sysindexes`, and `sysreferences` in Sybase ASE. Query catalog metadata only, through sqlgo with `--max-rows` and `--timeout`.
