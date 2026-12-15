-- sql-schema-explorer catalog extract for SQLite. Schema table and pragma functions only; never reads table rows.
-- Each section is one statement. Flags are '1' or '0'. Shadow tables of virtual tables are left out.

-- name: info
SELECT '' AS database_name, sqlite_version() AS server_version, 'main' AS default_schema;

-- name: objects
SELECT 'main' AS schema_name, l.name AS object_name, CASE WHEN l.type = 'view' THEN 'view' ELSE 'table' END AS kind, '' AS comment
FROM pragma_table_list l
WHERE l.schema = 'main' AND l.type IN ('table', 'view', 'virtual') AND l.name NOT LIKE 'sqlite\_%' ESCAPE '\'
ORDER BY 2;

-- name: columns
SELECT 'main' AS schema_name, l.name AS object_name, c.cid AS position, c.name AS column_name, lower(c.type) AS data_type,
       CASE WHEN c."notnull" = 1 OR (c.pk > 0 AND (l.wr = 1 OR lower(c.type) = 'integer')) THEN '0' ELSE '1' END AS nullable,
       CASE WHEN c.pk = 1 AND lower(c.type) = 'integer' AND l.wr = 0
                 AND (SELECT count(*) FROM pragma_table_xinfo(l.name) p WHERE p.pk > 0) = 1 THEN '1' ELSE '0' END AS is_identity,
       c.dflt_value AS default_value, '' AS comment
FROM pragma_table_list l JOIN pragma_table_xinfo(l.name) c
WHERE l.schema = 'main' AND l.type IN ('table', 'view', 'virtual') AND l.name NOT LIKE 'sqlite\_%' ESCAPE '\' AND c.hidden <> 1
ORDER BY 2, 3;

-- name: keys
SELECT 'main' AS schema_name, l.name AS object_name, 'primary key' AS key_name, '1' AS is_primary, c.pk AS position, c.name AS column_name
FROM pragma_table_list l JOIN pragma_table_xinfo(l.name) c
WHERE l.schema = 'main' AND l.type = 'table' AND l.name NOT LIKE 'sqlite\_%' ESCAPE '\' AND c.pk > 0
UNION ALL
SELECT 'main', l.name, i.name, '0', x.seqno, x.name
FROM pragma_table_list l JOIN pragma_index_list(l.name) i JOIN pragma_index_info(i.name) x
WHERE l.schema = 'main' AND l.type = 'table' AND i."unique" = 1 AND i.partial = 0 AND i.origin <> 'pk'
  AND NOT EXISTS (SELECT 1 FROM pragma_index_info(i.name) e WHERE e.name IS NULL)
ORDER BY 2, 4 DESC, 3, 5;

-- name: foreign_keys
-- An empty ref_column means the target's primary key.
SELECT 'main' AS schema_name, l.name AS object_name, 'fk' || f.id AS key_name, f.seq AS position,
       f."from" AS column_name, 'main' AS ref_schema, f."table" AS ref_table, f."to" AS ref_column
FROM pragma_table_list l JOIN pragma_foreign_key_list(l.name) f
WHERE l.schema = 'main' AND l.type = 'table'
ORDER BY 2, f.id, f.seq;

-- name: modules
SELECT 'main' AS schema_name, m.name AS module_name, m.type AS module_type, m.sql AS definition
FROM sqlite_schema m WHERE m.type IN ('view', 'trigger')
ORDER BY 2;
