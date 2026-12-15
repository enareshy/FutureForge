-- 0020: data model phase 1, step 7c. BOM on the shared record header, typed BOM lines, where-used by recursive SQL.
--
-- A BOM revision is a `bom` record (revisions of one BOM share a master). A BOM line belongs to a BOM revision and names
-- its parent and child as the BOM engine always has: by object key (an item number or id, or any external object id), with
-- an optional link to the record when the key is one. Where-used recurses over the keys, so it answers for every line the
-- old engine answers for, including objects that are not records.
--
--   record_bom_lines: bom_id (the BOM revision record), parent_key (null = top of the BOM), child_key, their types, line
--   status, the old line id (legacy_line_id); parent_id / child_id become optional links (set null when the record goes).

ALTER TABLE record_legacy_map DROP CONSTRAINT record_legacy_map_legacy_kind_check;
ALTER TABLE record_legacy_map ADD CONSTRAINT record_legacy_map_legacy_kind_check
  CHECK (legacy_kind IN ('pdm_item', 'pdm_item_revision', 'mes_process_plan', 'bom_header', 'bom_revision'));

ALTER TABLE record_bom_lines
  ADD COLUMN bom_id uuid,
  ADD COLUMN parent_key text,
  ADD COLUMN child_key text,
  ADD COLUMN parent_type text NOT NULL DEFAULT 'part',
  ADD COLUMN child_type text NOT NULL DEFAULT 'part',
  ADD COLUMN line_status text NOT NULL DEFAULT 'ACTIVE' CHECK (line_status IN ('DRAFT', 'ACTIVE', 'INACTIVE', 'OBSOLETE')),
  ADD COLUMN legacy_line_id bigint;

-- lines written by step 6's service: their keys are the records' display numbers
UPDATE record_bom_lines l SET parent_key = p.number, child_key = c.number
  FROM records p, records c
 WHERE p.tenant_id = l.tenant_id AND p.id = l.parent_id AND c.tenant_id = l.tenant_id AND c.id = l.child_id;
ALTER TABLE record_bom_lines ALTER COLUMN child_key SET NOT NULL;

ALTER TABLE record_bom_lines DROP CONSTRAINT record_bom_lines_parent_fk;
ALTER TABLE record_bom_lines DROP CONSTRAINT record_bom_lines_child_fk;
ALTER TABLE record_bom_lines DROP CONSTRAINT record_bom_lines_find_uq;
ALTER TABLE record_bom_lines DROP CONSTRAINT record_bom_lines_distinct_ck;
ALTER TABLE record_bom_lines ALTER COLUMN parent_id DROP NOT NULL;
ALTER TABLE record_bom_lines ALTER COLUMN child_id DROP NOT NULL;
ALTER TABLE record_bom_lines
  ADD CONSTRAINT record_bom_lines_parent_fk FOREIGN KEY (tenant_id, parent_id) REFERENCES records (tenant_id, id) ON DELETE SET NULL (parent_id),
  ADD CONSTRAINT record_bom_lines_child_fk FOREIGN KEY (tenant_id, child_id) REFERENCES records (tenant_id, id) ON DELETE SET NULL (child_id),
  ADD CONSTRAINT record_bom_lines_bom_fk FOREIGN KEY (tenant_id, bom_id) REFERENCES records (tenant_id, id) ON DELETE CASCADE;

CREATE UNIQUE INDEX record_bom_lines_legacy_uq ON record_bom_lines (tenant_id, legacy_line_id) WHERE legacy_line_id IS NOT NULL;
-- where-used goes up from a child key to the parents; uses goes down from a parent key
CREATE INDEX record_bom_lines_child_key_idx ON record_bom_lines (tenant_id, child_key, child_type);
CREATE INDEX record_bom_lines_parent_key_idx ON record_bom_lines (tenant_id, parent_key);
CREATE INDEX record_bom_lines_bom_idx ON record_bom_lines (tenant_id, bom_id, position);

SELECT set_config('app.registry_core_write', 'on', true);

INSERT INTO registry_definitions (namespace_key, kind, key, parent_key, name, body) VALUES
  ('core', 'value_list', 'bom_type', NULL, 'BOM type',
   '{"values":[{"key":"EBOM","label":"Engineering BOM","sequence":1},{"key":"MBOM","label":"Manufacturing BOM","sequence":2},{"key":"BOP","label":"Bill of process","sequence":3},{"key":"OTHER","label":"Other","sequence":4}]}'),
  ('core', 'attribute', 'bom_type', NULL, 'BOM type', '{"data_type":"string","value_list":"bom_type"}'),
  ('core', 'numbering', 'bom', NULL, 'BOM number', '{"pattern":"BOM-{seq:6}","scope":"tenant"}'),
  ('core', 'type', 'bom', 'record', 'Bill of material', '{"attributes":[{"key":"bom_type"}],"numbering":"bom"}');
