# Choosing a part with -s

`-s PATH` keeps one node of the output and everything under it. The header line gains `path=` with the path of the part shown, written so it can be passed back to `-s` with more names added.

## Writing a path

- Join names with dots. Each name matches a line under the one before it, by the name the line prints: `orders` in `orders: object[]`, or `@id` for an XML attribute.
- A line that prints a kind word and no name, such as `schemas`, `body` or a response `200`, matches that word. A line with both, such as `GET getUser`, matches either, and names are tried before kind words.
- Array items have no name of their own. Their fields print under the array, so `data.orders.sku` reaches `sku` in every item of `orders`.
- A root that is not an object prints as `$`. A path may start with `$` or leave it out.
- Put a name in double quotes when it holds a dot, starts with a quote or is empty. Inside quotes, a backslash makes the next character literal, as in `"say \"hi\""`. Spaces need no quotes beyond the shell's.
- When two lines at one level match, the first one wins.
- Under `--names hash`, write the hashes the output prints. Raw names do not match. Under `--names omit`, only kind words match.

## Parts of each format

| Format | Path |
| --- | --- |
| JSON, YAML, JSONL | keys, at any depth |
| XML | elements, then `@attribute` |
| CSV, TSV | a column |
| .env | a key |
| XLSX | a sheet, then a table, then a column |
| Parquet | a column, then the fields of its groups, such as `tags.list.element` |
| OpenAPI | a path such as `/users/{id}`, then a method or operationId, then a parameter, `body` or response. Or `schemas`, then a schema and its properties |
| JSON Schema | `schema` or `defs`, then properties |
| GraphQL | a type, input, interface or enum, then a field |
| Protobuf | a message, enum or service, then nested messages, oneofs, fields and rpcs |
| Database, SQL file | `-s` names a table or view, not a path. A SQL file also takes `schema.table` |

## When a name does not match

The run stops with an error that gives the path that did match and the names under it, cut to the `-o` budget. The error does not repeat the name asked for, and it never holds a value.
