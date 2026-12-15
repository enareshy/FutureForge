-- Data model phase 1, step 7d: extension points and the PDM module (docs/PRODUCT_CORE.md).
--   * record_hook_cursors: how far each consumer (the after-hook dispatcher) has read a customer's outbox, so an
--     after-hook fires once per event, in outbox order.
--   * the PDM extension of Item, packaged in the module namespace mod-pdm: type pdm_part extends part with material and
--     cad_model_ref. A customer's records of a module type are read-only when the module's licence is switched off.

CREATE TABLE record_hook_cursors (
  tenant_id bigint NOT NULL REFERENCES organizations(id),
  consumer text NOT NULL,
  last_seq bigint NOT NULL DEFAULT 0,
  fired bigint NOT NULL DEFAULT 0,
  failed bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, consumer)
);

ALTER TABLE record_hook_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE record_hook_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON record_hook_cursors
  USING (nullif(current_setting('app.tenant_id', true), '') IS NULL OR tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (nullif(current_setting('app.tenant_id', true), '') IS NULL OR tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

SELECT set_config('app.registry_core_write', 'on', true);

INSERT INTO registry_definitions (namespace_key, kind, key, parent_key, name, body) VALUES
  ('mod-pdm', 'attribute', 'material', NULL, 'Material', '{"data_type":"string"}'),
  ('mod-pdm', 'attribute', 'cad_model_ref', NULL, 'CAD model reference', '{"data_type":"string"}'),
  ('mod-pdm', 'type', 'pdm_part', 'part', 'PDM part', '{"attributes":[{"key":"material"},{"key":"cad_model_ref"}]}');
