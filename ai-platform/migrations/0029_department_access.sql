-- 0029_department_access.sql — department-level access to records synced from the enterprise platform.
--
-- The enterprise backend decides who may see a PDM item, BOM, change order or quality record (department
-- ownership, record shares, explicit hides; see docs/ACCESS_MANAGEMENT.md). The AI platform keeps copies of those
-- records, so it must apply the same rule or an answer could reveal what the person cannot open in the enterprise
-- application. This migration adds the data and the row-level policies; the API sets the caller's scope per
-- transaction (`ai.access_scope`, see infrastructure/db/database.py).
--
--   * ai.record_access   owning organization of each synced record, written by the sync projector;
--   * graph_entities.access_type / access_id  which synced record a graph entity stands for;
--   * ai.access_allows(type, id)  the decision, mirroring the enterprise rule: hide beats allow, then
--     everywhere / owning-organization / shared-record allow, otherwise deny;
--   * RESTRICTIVE SELECT policies that AND with the existing tenant policies. They only bite for rows that came from the
--     enterprise (`source_system = 'helix-enterprise'`) and only when a scope is set. With no scope (workers, the
--     projector, system scope) everything stays visible, so background work is unaffected.

CREATE TABLE IF NOT EXISTS ai.record_access (
  tenant_id       bigint      NOT NULL,
  object_type     text        NOT NULL,
  object_id       text        NOT NULL,
  organization_id bigint,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, object_type, object_id)
);

ALTER TABLE ai.graph_entities ADD COLUMN IF NOT EXISTS access_type text;
ALTER TABLE ai.graph_entities ADD COLUMN IF NOT EXISTS access_id   text;

ALTER TABLE ai.record_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.record_access FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai.record_access;
CREATE POLICY tenant_isolation ON ai.record_access FOR ALL TO PUBLIC
  USING (ai.tenant_isolation_allows(tenant_id))
  WITH CHECK (ai.tenant_isolation_allows(tenant_id));

CREATE OR REPLACE FUNCTION ai.access_scope()
RETURNS jsonb
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $$
  SELECT NULLIF(current_setting('ai.access_scope', true), '')::jsonb
$$;

CREATE OR REPLACE FUNCTION ai.access_allows(p_type text, p_id text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  scope  jsonb := ai.access_scope();
  t      jsonb;
  org    bigint;
  idnum  bigint;
BEGIN
  -- No scope (workers, projector, system scope) or an untyped row: not governed here.
  IF scope IS NULL OR p_type IS NULL OR ai.system_access() THEN
    RETURN true;
  END IF;
  t := scope -> 'types' -> p_type;
  IF t IS NULL THEN
    RETURN false;  -- the caller holds no permission on this kind of record
  END IF;
  IF p_id ~ '^[0-9]{1,18}$' THEN
    idnum := p_id::bigint;
  END IF;
  IF idnum IS NOT NULL AND (t -> 'deny_ids') @> to_jsonb(idnum) THEN
    RETURN false;
  END IF;
  SELECT organization_id INTO org FROM ai.record_access
   WHERE tenant_id = ai.current_tenant_id() AND object_type = p_type AND object_id = p_id;
  IF org IS NOT NULL AND (t -> 'deny_orgs') @> to_jsonb(org) THEN
    RETURN false;
  END IF;
  IF COALESCE((t ->> 'allow_all')::boolean, false) THEN
    RETURN true;
  END IF;
  IF org IS NOT NULL AND (t -> 'allow_orgs') @> to_jsonb(org) THEN
    RETURN true;
  END IF;
  IF idnum IS NOT NULL AND (t -> 'allow_ids') @> to_jsonb(idnum) THEN
    RETURN true;
  END IF;
  RETURN false;
END
$$;

COMMENT ON FUNCTION ai.access_allows(text, text) IS
  'May the current scoped caller read the synced enterprise record (type, enterprise id)? True when no scope is set.';

DO $$
DECLARE
  spec record;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('product_items', 'pdm_item'),
      ('bom_headers', 'bom_header'),
      ('quality_issues', 'quality_issue'),
      ('quality_actions', 'quality_action')
    ) AS v(tbl, otype)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS access_scope ON ai.%I', spec.tbl);
    EXECUTE format(
      'CREATE POLICY access_scope ON ai.%I AS RESTRICTIVE FOR SELECT TO PUBLIC '
      'USING (source_system IS DISTINCT FROM ''helix-enterprise'' OR ai.access_allows(%L, external_id))',
      spec.tbl, spec.otype);
  END LOOP;

  -- Graph entities stand for a synced record through access_type / access_id (set by the projector).
  DROP POLICY IF EXISTS access_scope ON ai.graph_entities;
  CREATE POLICY access_scope ON ai.graph_entities AS RESTRICTIVE FOR SELECT TO PUBLIC
    USING (access_type IS NULL OR ai.access_allows(access_type, access_id));

  -- Children follow their parent: they are visible only when the parent is (the parent's own policies apply inside).
  DROP POLICY IF EXISTS access_scope ON ai.product_revisions;
  CREATE POLICY access_scope ON ai.product_revisions AS RESTRICTIVE FOR SELECT TO PUBLIC
    USING (EXISTS (SELECT 1 FROM ai.product_items i WHERE i.id = item_id));
  DROP POLICY IF EXISTS access_scope ON ai.bom_lines;
  CREATE POLICY access_scope ON ai.bom_lines AS RESTRICTIVE FOR SELECT TO PUBLIC
    USING (EXISTS (SELECT 1 FROM ai.bom_headers h WHERE h.id = bom_header_id));
  DROP POLICY IF EXISTS access_scope ON ai.quality_root_causes;
  CREATE POLICY access_scope ON ai.quality_root_causes AS RESTRICTIVE FOR SELECT TO PUBLIC
    USING (EXISTS (SELECT 1 FROM ai.quality_issues q WHERE q.id = quality_issue_id));
  -- A relationship is visible only when both of its ends are.
  DROP POLICY IF EXISTS access_scope ON ai.graph_relationships;
  CREATE POLICY access_scope ON ai.graph_relationships AS RESTRICTIVE FOR SELECT TO PUBLIC
    USING (EXISTS (SELECT 1 FROM ai.graph_entities s WHERE s.id = source_entity_id)
       AND EXISTS (SELECT 1 FROM ai.graph_entities t WHERE t.id = target_entity_id));
END
$$;
