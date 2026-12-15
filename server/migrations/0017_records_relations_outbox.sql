-- 0017: data model phase 1, step 6. Global ids, the shared record header, relations, typed BOM lines and the outbox.
--
-- New tables next to the existing ones (expand, then contract); the pilot types (part, document and the types built on
-- them) are saved here through server/services/records. See docs/RECORDS_AND_OUTBOX.md.
--
--   records            one header for every core record. id is a UUID v7 made by the application (no database default).
--                      number is the display number, unique per customer only. Hash-partitioned on tenant_id.
--   record_relations   typed links between records by global id, indexed both ways. Hash-partitioned on tenant_id.
--   record_bom_lines   typed BOM line (parent, child, quantity, unit, find number).
--   record_outbox      one event per create, change and delete, written in the same transaction as the change.
--                      Hash-partitioned on tenant_id.
--   record_counters    the display-number counter per customer and numbering definition.
--
-- Every key and index leads with tenant_id; every link carries the tenant (composite foreign keys), so a record can
-- never be linked to another customer's record.

CREATE TABLE records (
  tenant_id bigint NOT NULL REFERENCES organizations(id),
  id uuid NOT NULL,
  type_key text NOT NULL,
  number text NOT NULL CHECK (number <> ''),
  name text NOT NULL,
  master_id uuid NOT NULL,
  revision text NOT NULL DEFAULT 'A',
  lifecycle_key text NOT NULL,
  state text NOT NULL,
  state_category text NOT NULL REFERENCES registry_status_categories(key),
  ext jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(ext) = 'object'),
  row_version integer NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT records_number_uq UNIQUE (tenant_id, number),
  CONSTRAINT records_revision_uq UNIQUE (tenant_id, master_id, revision)
) PARTITION BY HASH (tenant_id);
CREATE INDEX records_type_idx ON records (tenant_id, type_key, number);
CREATE INDEX records_state_idx ON records (tenant_id, state_category);

CREATE TABLE record_relations (
  tenant_id bigint NOT NULL REFERENCES organizations(id),
  id uuid NOT NULL,
  type_key text NOT NULL,
  source_id uuid NOT NULL,
  target_id uuid NOT NULL,
  ext jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(ext) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT record_relations_pair_uq UNIQUE (tenant_id, type_key, source_id, target_id),
  CONSTRAINT record_relations_distinct_ck CHECK (source_id <> target_id),
  CONSTRAINT record_relations_source_fk FOREIGN KEY (tenant_id, source_id) REFERENCES records (tenant_id, id),
  CONSTRAINT record_relations_target_fk FOREIGN KEY (tenant_id, target_id) REFERENCES records (tenant_id, id)
) PARTITION BY HASH (tenant_id);
-- both ways: what does this record point to, and what points to it
CREATE INDEX record_relations_out_idx ON record_relations (tenant_id, source_id, type_key);
CREATE INDEX record_relations_in_idx ON record_relations (tenant_id, target_id, type_key);

CREATE TABLE record_bom_lines (
  tenant_id bigint NOT NULL REFERENCES organizations(id),
  id uuid NOT NULL,
  parent_id uuid NOT NULL,
  child_id uuid NOT NULL,
  find_number text NOT NULL DEFAULT '',
  quantity numeric NOT NULL CHECK (quantity > 0),
  uom text NOT NULL DEFAULT 'each',
  position integer NOT NULL DEFAULT 0,
  ext jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(ext) = 'object'),
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT record_bom_lines_find_uq UNIQUE (tenant_id, parent_id, find_number, child_id),
  CONSTRAINT record_bom_lines_distinct_ck CHECK (parent_id <> child_id),
  CONSTRAINT record_bom_lines_parent_fk FOREIGN KEY (tenant_id, parent_id) REFERENCES records (tenant_id, id),
  CONSTRAINT record_bom_lines_child_fk FOREIGN KEY (tenant_id, child_id) REFERENCES records (tenant_id, id)
);
CREATE INDEX record_bom_lines_parent_idx ON record_bom_lines (tenant_id, parent_id, position);
CREATE INDEX record_bom_lines_child_idx ON record_bom_lines (tenant_id, child_id);

CREATE SEQUENCE record_outbox_seq;

CREATE TABLE record_outbox (
  tenant_id bigint NOT NULL REFERENCES organizations(id),
  seq bigint NOT NULL DEFAULT nextval('record_outbox_seq'),
  event_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('record.created', 'record.changed', 'record.deleted')),
  type_key text NOT NULL,
  record_id uuid NOT NULL,
  row_version integer NOT NULL,
  committed_at timestamptz NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  PRIMARY KEY (tenant_id, seq),
  CONSTRAINT record_outbox_event_uq UNIQUE (tenant_id, event_id),
  -- one event per version of a record: the order of a record's events is its row_version
  CONSTRAINT record_outbox_version_uq UNIQUE (tenant_id, record_id, row_version)
) PARTITION BY HASH (tenant_id);

CREATE TABLE record_counters (
  tenant_id bigint NOT NULL REFERENCES organizations(id),
  numbering_key text NOT NULL,
  last_value bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, numbering_key)
);

-- Events are history: appended, never edited.
CREATE FUNCTION record_outbox_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'record_outbox events are never updated' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER record_outbox_no_update BEFORE UPDATE ON record_outbox
  FOR EACH ROW EXECUTE FUNCTION record_outbox_append_only();

-- Eight hash partitions each for the three largest tables.
DO $$
DECLARE
  t text;
  i integer;
BEGIN
  FOREACH t IN ARRAY ARRAY['records', 'record_relations', 'record_outbox'] LOOP
    FOR i IN 0..7 LOOP
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES WITH (MODULUS 8, REMAINDER %s)', t || '_p' || i, t, i);
    END LOOP;
  END LOOP;
END $$;
