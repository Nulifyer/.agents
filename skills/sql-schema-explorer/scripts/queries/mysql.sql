-- sql-schema-explorer catalog extract for MySQL 8+ and MariaDB 10.5+. information_schema only; never reads table rows.
-- Each section is one statement. Flags are '1' or '0'. The caller replaces :database with a checked, quoted name.

-- name: info
SELECT s.schema_name AS database_name, version() AS server_version, s.schema_name AS default_schema
FROM information_schema.schemata s WHERE s.schema_name = :database;

-- name: objects
SELECT t.table_schema AS schema_name, t.table_name AS object_name,
       CASE WHEN t.table_type LIKE '%VIEW' THEN 'view' ELSE 'table' END AS kind,
       CASE WHEN t.table_type LIKE '%VIEW' THEN '' ELSE t.table_comment END AS comment
FROM information_schema.tables t WHERE t.table_schema = :database
ORDER BY 1, 2;

-- name: columns
SELECT c.table_schema AS schema_name, c.table_name AS object_name, c.ordinal_position AS position, c.column_name AS column_name,
       c.column_type AS data_type, CASE WHEN c.is_nullable = 'YES' THEN '1' ELSE '0' END AS nullable,
       CASE WHEN c.extra LIKE '%auto_increment%' THEN '1' ELSE '0' END AS is_identity,
       c.column_default AS default_value, c.column_comment AS comment
FROM information_schema.columns c WHERE c.table_schema = :database
ORDER BY 1, 2, 3;

-- name: keys
-- A NULL column (expression) or a prefix length means the index does not make whole columns unique.
SELECT s.table_schema AS schema_name, s.table_name AS object_name, s.index_name AS key_name,
       CASE WHEN s.index_name = 'PRIMARY' THEN '1' ELSE '0' END AS is_primary, s.seq_in_index AS position, s.column_name AS column_name
FROM information_schema.statistics s
WHERE s.table_schema = :database AND s.non_unique = 0
  AND NOT EXISTS (SELECT 1 FROM information_schema.statistics x WHERE x.table_schema = s.table_schema AND x.table_name = s.table_name
                  AND x.index_name = s.index_name AND (x.column_name IS NULL OR (x.sub_part IS NOT NULL AND x.index_name <> 'PRIMARY')))
ORDER BY 1, 2, 3, 5;

-- name: foreign_keys
SELECT k.table_schema AS schema_name, k.table_name AS object_name, k.constraint_name AS key_name, k.ordinal_position AS position,
       k.column_name AS column_name, k.referenced_table_schema AS ref_schema, k.referenced_table_name AS ref_table, k.referenced_column_name AS ref_column
FROM information_schema.key_column_usage k
WHERE k.table_schema = :database AND k.referenced_table_name IS NOT NULL
ORDER BY 1, 2, 3, 4;

-- name: modules
SELECT v.table_schema AS schema_name, v.table_name AS module_name, 'view' AS module_type, v.view_definition AS definition
FROM information_schema.views v WHERE v.table_schema = :database
UNION ALL
SELECT r.routine_schema, r.routine_name, 'routine', r.routine_definition
FROM information_schema.routines r WHERE r.routine_schema = :database
ORDER BY 1, 2;
