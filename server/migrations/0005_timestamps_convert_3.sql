-- 0005: step 3b, part 4 of 7. Convert the "*_at" TEXT columns of tables integration_api_clients up to before mes_work_order_operations to timestamptz.
--
-- See 0002 for the rules. The work is split across several files, each its own transaction, because one transaction
-- cannot hold the locks for every table and index of the schema at once. A column that is already timestamptz is
-- skipped, so a file can safely be run again after a failure.

SET LOCAL timezone = 'UTC';

-- A CHECK that mentions two columns (ended_at > started_at) cannot survive converting them one at a time: set every
-- check that touches a converted column aside, convert, then add each back unchanged (it now compares timestamps).
CREATE TEMP TABLE ff_checks ON COMMIT DROP AS
SELECT DISTINCT con.conrelid::regclass::text AS table_name, con.conname, pg_get_constraintdef(con.oid) AS def
FROM pg_constraint con
JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
JOIN information_schema.columns c ON c.table_schema = current_schema() AND c.table_name = con.conrelid::regclass::text
  AND c.column_name = att.attname AND c.data_type = 'text' AND c.column_name LIKE '%\_at' AND c.table_name COLLATE "C" >= 'integration_api_clients' AND c.table_name COLLATE "C" < 'mes_work_order_operations'
WHERE con.contype = 'c';

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM ff_checks LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.table_name, r.conname);
  END LOOP;
END $$;

DO $$
DECLARE
  col record;
BEGIN
  FOR col IN
    SELECT c.table_name, c.column_name, c.column_default IS NOT NULL AS has_default
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = current_schema() AND c.data_type = 'text' AND c.column_name LIKE '%\_at' AND c.table_name COLLATE "C" >= 'integration_api_clients' AND c.table_name COLLATE "C" < 'mes_work_order_operations'
    ORDER BY c.table_name, c.column_name
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I DROP DEFAULT', current_schema(), col.table_name, col.column_name);
    EXECUTE format(
      'ALTER TABLE %I.%I ALTER COLUMN %I TYPE timestamptz USING NULLIF(btrim(%I), '''')::timestamptz',
      current_schema(), col.table_name, col.column_name, col.column_name);
    IF col.has_default THEN
      EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT now()', current_schema(), col.table_name, col.column_name);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM ff_checks LOOP
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s', r.table_name, r.conname, r.def);
  END LOOP;
END $$;
