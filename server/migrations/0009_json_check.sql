-- 0009: step 3c, part 1 of 7. Check that every "*_json" TEXT value can become JSONB. Changes nothing.
--
-- Until now these columns were TEXT, so nothing stopped a value that is not JSON being stored. Parts 2-7 (0010-0015)
-- convert the columns to jsonb. An empty string (which meant "nothing") becomes NULL where the column allows it and the
-- JSON value null where it does not; a text default becomes the same JSON value. This part runs first and stops the
-- whole sequence, with the list of offending columns, if any value is not valid JSON, so a bad value is found before
-- anything has been changed.

CREATE OR REPLACE FUNCTION pg_temp.ff_is_json(v text) RETURNS boolean LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM v::jsonb;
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
    WHERE table_schema = current_schema() AND data_type = 'text' AND column_name LIKE '%\_json'
    ORDER BY table_name, column_name
  LOOP
    EXECUTE format(
      'SELECT count(*) FROM %I.%I t WHERE btrim(t.%I) <> '''' AND NOT pg_temp.ff_is_json(t.%I)',
      current_schema(), col.table_name, col.column_name, col.column_name) INTO bad;
    IF bad > 0 THEN report := report || format(E'\n  %s.%s: %s value(s)', col.table_name, col.column_name, bad); END IF;
  END LOOP;
  IF report <> '' THEN RAISE EXCEPTION 'Cannot convert to jsonb; values that are not valid JSON in:%', report; END IF;
END $$;
