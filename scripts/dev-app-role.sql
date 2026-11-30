-- Dev only: let the ordinary application role own the enterprise objects of the dev database, so the API can run its
-- startup schema bootstrap as that role. The role is neither superuser nor BYPASSRLS, so the tenant wall applies to it
-- even as the table owner (the policies are FORCEd). Objects of the `ai` schema and extensions are not touched.
DO $$
DECLARE
  obj record;
BEGIN
  GRANT USAGE, CREATE ON SCHEMA public TO helix_app;
  FOR obj IN SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
                AND pg_get_userbyid(c.relowner) <> 'helix_app'
  LOOP
    EXECUTE format('ALTER %s public.%I OWNER TO helix_app',
      CASE obj.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END,
      obj.relname);
  END LOOP;
END
$$;
