-- 0014: step 3c, part 6 of 7. Convert the "*_json" TEXT columns of tables pdm_revision_rule_versions up to before requirement_baselines to jsonb.
--
-- See 0009 for the rules. Split across several files, each its own transaction, because one transaction cannot hold the
-- locks for every table and index of the schema at once. A column that is already jsonb is skipped, so a file can safely
-- be run again after a failure.

-- A CHECK that mentions a converted column cannot survive the type change as written: set every such check aside,
-- convert, then add each back unchanged.
CREATE TEMP TABLE ff_checks ON COMMIT DROP AS
SELECT DISTINCT con.conrelid::regclass::text AS table_name, con.conname, pg_get_constraintdef(con.oid) AS def
FROM pg_constraint con
JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
JOIN information_schema.columns c ON c.table_schema = current_schema() AND c.table_name = con.conrelid::regclass::text
  AND c.column_name = att.attname AND c.data_type = 'text' AND c.column_name LIKE '%\_json' AND c.table_name COLLATE "C" >= 'pdm_revision_rule_versions' AND c.table_name COLLATE "C" < 'requirement_baselines'
WHERE con.contype = 'c';

-- A trigram text-search index on a converted column (gin_trgm_ops cannot index jsonb) is set aside the same way and
-- rebuilt on the column's text form, which is what searches ask for (column::text ILIKE ...).
CREATE TEMP TABLE ff_indexes ON COMMIT DROP AS
SELECT i.indexname,
       regexp_replace(regexp_replace(i.indexdef,
         '\((\w+_json) gin_trgm_ops\)', '(((\1)::text) gin_trgm_ops)'),
         'lower\((\w+_json)\) gin_trgm_ops', 'lower((\1)::text) gin_trgm_ops') AS def
FROM pg_indexes i
WHERE i.schemaname = current_schema() AND i.indexdef LIKE '%gin_trgm_ops%'
  AND i.indexdef ~ '(\(|lower\()\w+_json\)? gin_trgm_ops' AND i.tablename COLLATE "C" >= 'pdm_revision_rule_versions' AND i.tablename COLLATE "C" < 'requirement_baselines';

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM ff_checks LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.table_name, r.conname);
  END LOOP;
  FOR r IN SELECT * FROM ff_indexes LOOP
    EXECUTE format('DROP INDEX %I.%I', current_schema(), r.indexname);
  END LOOP;
END $$;

DO $$
DECLARE
  col record;
  literal text;
  empty text;
BEGIN
  FOR col IN
    SELECT c.table_name, c.column_name, c.column_default, c.is_nullable = 'YES' AS nullable
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = current_schema() AND c.data_type = 'text' AND c.column_name LIKE '%\_json' AND c.table_name COLLATE "C" >= 'pdm_revision_rule_versions' AND c.table_name COLLATE "C" < 'requirement_baselines'
    ORDER BY c.table_name, c.column_name
  LOOP
    literal := NULL;
    IF col.column_default IS NOT NULL THEN
      literal := substring(col.column_default from '^''(.*)''::text$');
      IF literal IS NULL THEN
        RAISE EXCEPTION 'Unexpected default % on %.%', col.column_default, col.table_name, col.column_name;
      END IF;
      literal := replace(literal, '''''', '''');
    END IF;
    empty := CASE WHEN col.nullable THEN 'NULL' ELSE '''null''::jsonb' END;
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I DROP DEFAULT', current_schema(), col.table_name, col.column_name);
    EXECUTE format(
      'ALTER TABLE %I.%I ALTER COLUMN %I TYPE jsonb USING (CASE WHEN btrim(%I) = '''' THEN %s ELSE btrim(%I)::jsonb END)',
      current_schema(), col.table_name, col.column_name, col.column_name, empty, col.column_name);
    IF literal IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT %L::jsonb', current_schema(), col.table_name, col.column_name,
        CASE WHEN btrim(literal) = '' THEN 'null' ELSE literal END);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM ff_checks LOOP
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s', r.table_name, r.conname, r.def);
  END LOOP;
  FOR r IN SELECT * FROM ff_indexes LOOP
    EXECUTE r.def;
  END LOOP;
END $$;
