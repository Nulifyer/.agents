-- sql-schema-explorer catalog extract for SQL Server 2016+ (FOR JSON).
-- Catalog views only; never reads table rows. The caller prefixes `USE [<database>];`.
-- Returns exactly one row with one column `doc` holding the catalog as JSON.
SET NOCOUNT ON;
SELECT (
  SELECT
    DB_NAME() AS [database],
    CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64)) AS [serverVersion],
    CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)) AS [collation],
    (
      SELECT
        s.name AS [schema], o.name AS [name],
        CASE o.type WHEN 'U' THEN 'table' ELSE 'view' END AS [kind],
        CAST(ep.value AS nvarchar(4000)) AS [comment],
        (
          SELECT
            c.column_id AS [ordinal], c.name AS [name], ty.name AS [baseType],
            CAST(CASE WHEN ty.is_user_defined = 1 THEN 1 ELSE 0 END AS bit) AS [userType],
            c.max_length AS [maxLength], c.precision AS [precision], c.scale AS [scale],
            c.is_nullable AS [nullable], c.is_identity AS [identity], c.is_computed AS [computed],
            OBJECT_DEFINITION(c.default_object_id) AS [default],
            CAST(cep.value AS nvarchar(4000)) AS [comment]
          FROM sys.columns c
          JOIN sys.types ty ON ty.user_type_id = c.user_type_id
          LEFT JOIN sys.extended_properties cep
            ON cep.class = 1 AND cep.major_id = c.object_id AND cep.minor_id = c.column_id AND cep.name = 'MS_Description'
          WHERE c.object_id = o.object_id
          ORDER BY c.column_id
          FOR JSON PATH, INCLUDE_NULL_VALUES
        ) AS [columns],
        (
          SELECT i.name AS [name], i.is_primary_key AS [primary], i.is_unique AS [unique],
            (SELECT col.name AS [c]
               FROM sys.index_columns ic
               JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
              WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
              ORDER BY ic.key_ordinal
              FOR JSON PATH) AS [columns]
          FROM sys.indexes i
          WHERE i.object_id = o.object_id AND i.type > 0 AND i.is_hypothetical = 0 AND (i.is_primary_key = 1 OR i.is_unique = 1)
          ORDER BY i.is_primary_key DESC, i.name
          FOR JSON PATH
        ) AS [indexes],
        (
          SELECT fk.name AS [name], rs.name AS [refSchema], ro.name AS [refTable],
            (SELECT pc.name AS [from], rc.name AS [to]
               FROM sys.foreign_key_columns fkc
               JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
               JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
              WHERE fkc.constraint_object_id = fk.object_id
              ORDER BY fkc.constraint_column_id
              FOR JSON PATH) AS [columns]
          FROM sys.foreign_keys fk
          JOIN sys.objects ro ON ro.object_id = fk.referenced_object_id
          JOIN sys.schemas rs ON rs.schema_id = ro.schema_id
          WHERE fk.parent_object_id = o.object_id
          ORDER BY fk.name
          FOR JSON PATH
        ) AS [foreignKeys]
      FROM sys.objects o
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      LEFT JOIN sys.extended_properties ep
        ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
      WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
      ORDER BY s.name, o.name
      FOR JSON PATH, INCLUDE_NULL_VALUES
    ) AS [objects],
    (
      SELECT s.name AS [schema], o.name AS [name], RTRIM(o.type) AS [type], m.definition AS [definition]
      FROM sys.sql_modules m
      JOIN sys.objects o ON o.object_id = m.object_id
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      WHERE o.is_ms_shipped = 0 AND o.type IN ('V', 'P', 'FN', 'IF', 'TF')
      ORDER BY s.name, o.name
      FOR JSON PATH
    ) AS [modules]
  FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES
) AS doc;
