-- 0018: data model phase 1, step 7a. Item and revisions on the shared record header.
--
--   * records: a revision is a record of its own that shares master_id with the other revisions, so the display number
--     is unique per (customer, number, revision) instead of per (customer, number); revision_seq orders the revisions.
--   * record_legacy_map: which old row (pdm_items / pdm_item_revisions) a record mirrors. The old tables stay readable and
--     writable until a later contract step; the mirror keeps the new records in step (docs/PRODUCT_CORE.md).
--   * registry: the core type `item` (part is now an item), its attributes and value list.
--   * row-level security on the new tables, permanently: with no tenant on the session (jobs, scripts, migrations) every
--     row is visible, with one every other customer's rows are hidden. Same rule as services/tenant-wall.js.

ALTER TABLE records ADD COLUMN revision_seq integer NOT NULL DEFAULT 1 CHECK (revision_seq >= 1);
ALTER TABLE records DROP CONSTRAINT records_number_uq;
ALTER TABLE records ADD CONSTRAINT records_number_revision_uq UNIQUE (tenant_id, number, revision);
CREATE INDEX records_master_idx ON records (tenant_id, master_id, revision_seq);

CREATE TABLE record_legacy_map (
  tenant_id bigint NOT NULL REFERENCES organizations(id),
  legacy_kind text NOT NULL CHECK (legacy_kind IN ('pdm_item', 'pdm_item_revision')),
  legacy_id bigint NOT NULL,
  record_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, legacy_kind, legacy_id),
  CONSTRAINT record_legacy_map_record_uq UNIQUE (tenant_id, record_id),
  CONSTRAINT record_legacy_map_record_fk FOREIGN KEY (tenant_id, record_id) REFERENCES records (tenant_id, id) ON DELETE CASCADE
);

SELECT set_config('app.registry_core_write', 'on', true);

INSERT INTO registry_definitions (namespace_key, kind, key, parent_key, name, body) VALUES
  ('core', 'value_list', 'item_type', NULL, 'Item type',
   '{"values":[{"key":"PART","label":"Part","sequence":1},{"key":"PRODUCT","label":"Product","sequence":2},{"key":"ASSEMBLY","label":"Assembly","sequence":3},{"key":"DOCUMENT","label":"Document","sequence":4},{"key":"OTHER","label":"Other","sequence":5}]}'),
  ('core', 'attribute', 'item_type', NULL, 'Item type', '{"data_type":"string","value_list":"item_type"}'),
  ('core', 'attribute', 'classification_code', NULL, 'Classification', '{"data_type":"string"}'),
  ('core', 'type', 'item', 'record', 'Item', '{"attributes":[{"key":"item_type"},{"key":"classification_code"}],"numbering":"part"}');

-- a part is an item
UPDATE registry_definitions SET parent_key = 'item' WHERE namespace_key = 'core' AND kind = 'type' AND key = 'part';

-- Row-level security on every tenant table added since step 5 (the wall's rule, always on).
DO $$
DECLARE
  t text;
  rule text;
BEGIN
  FOR t IN
    SELECT c.relname FROM pg_class c
     WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p')
       AND (c.relname LIKE 'record\_%' OR c.relname = 'records' OR c.relname LIKE 'records\_p%' OR c.relname IN ('registry_definitions', 'registry_versions', 'registry_tenant_state', 'registry_licences', 'registry_namespaces'))
  LOOP
    IF t = 'registry_definitions' OR t = 'registry_namespaces' THEN
      rule := $r$nullif(current_setting('app.tenant_id', true), '') IS NULL OR tenant_id IS NULL OR tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint$r$;
    ELSE
      rule := $r$nullif(current_setting('app.tenant_id', true), '') IS NULL OR tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint$r$;
    END IF;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_wall ON %I', t);
    EXECUTE format('CREATE POLICY tenant_wall ON %I USING (%s) WITH CHECK (%s)', t, rule, rule);
  END LOOP;
END $$;
