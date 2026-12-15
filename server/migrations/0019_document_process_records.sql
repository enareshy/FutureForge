-- 0019: data model phase 1, step 7b. Document and Process on the shared record header.
--
--   * record_legacy_map also maps MES process plans;
--   * registry core: the type `process` (numbering PR-{seq:6}); the type `document` carries a classification code.
-- A document is an old PDM item of type DOCUMENT; a process is an old MES process plan, its revisions sharing a master.

ALTER TABLE record_legacy_map DROP CONSTRAINT record_legacy_map_legacy_kind_check;
ALTER TABLE record_legacy_map ADD CONSTRAINT record_legacy_map_legacy_kind_check
  CHECK (legacy_kind IN ('pdm_item', 'pdm_item_revision', 'mes_process_plan'));

SELECT set_config('app.registry_core_write', 'on', true);

INSERT INTO registry_definitions (namespace_key, kind, key, parent_key, name, body) VALUES
  ('core', 'numbering', 'process', NULL, 'Process number', '{"pattern":"PR-{seq:6}","scope":"tenant"}'),
  ('core', 'type', 'process', 'record', 'Process', '{"attributes":[],"numbering":"process"}');

UPDATE registry_definitions SET body = '{"attributes":[{"key":"classification_code"}],"numbering":"document"}'
 WHERE namespace_key = 'core' AND kind = 'type' AND key = 'document';
