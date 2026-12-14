-- 0002: step 3b, part 1 of 7. Check that every "*_at" TEXT value can become a timestamp. Changes nothing.
--
-- Until now these columns were TEXT, written either by a column default ('YYYY-MM-DD HH24:MI:SS', UTC) or by the
-- application (ISO-8601 with a Z), and nothing stopped a malformed value being stored. Parts 2-7 (0003-0008) convert the
-- columns to timestamptz; a value without a zone is read as UTC, which is how it was written, and an empty string
-- (which meant "no value") becomes NULL. This part runs first and stops the whole sequence, with the list of offending
-- columns, if any value cannot be converted, so a bad value is found before anything has been changed.

SET LOCAL timezone = 'UTC';

CREATE OR REPLACE FUNCTION pg_temp.ff_is_timestamp(v text) RETURNS boolean LANGUAGE plpgsql AS $f$
BEGIN
  IF v !~ '^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?\s*(Z|[+-]\d{2}(:?\d{2})?)?$' THEN RETURN false; END IF;
  PERFORM v::timestamptz;
  RETURN true;
EXCEPTION WHEN others THEN
  RETURN false;
END
$f$;

DO $$
DECLARE
  col record;
  bad bigint;
  report text := '';
BEGIN
  FOR col IN
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND data_type = 'text' AND column_name LIKE '%\_at'
    ORDER BY table_name, column_name
  LOOP
    EXECUTE format(
      'SELECT count(*) FROM %I.%I t WHERE NULLIF(btrim(t.%I), '''') IS NOT NULL AND NOT pg_temp.ff_is_timestamp(btrim(t.%I))',
      current_schema(), col.table_name, col.column_name, col.column_name) INTO bad;
    IF bad > 0 THEN report := report || format(E'\n  %s.%s: %s value(s)', col.table_name, col.column_name, bad); END IF;
  END LOOP;
  IF report <> '' THEN RAISE EXCEPTION 'Cannot convert to timestamptz; unparseable values in:%', report; END IF;
END $$;
