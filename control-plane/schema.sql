-- Control plane catalogue (SaaS only). Its own database: it holds which customer lives in which cell, what they are
-- entitled to, and usage figures. No customer business data and no customer user credentials.
CREATE TABLE IF NOT EXISTS cp_cells (
  id               BIGSERIAL PRIMARY KEY,
  code             TEXT NOT NULL UNIQUE,
  kind             TEXT NOT NULL CHECK (kind IN ('shared', 'dedicated')),
  region           TEXT NOT NULL,
  placement        TEXT NOT NULL DEFAULT 'shared-account' CHECK (placement IN ('shared-account', 'dedicated-account')),
  api_url          TEXT NOT NULL,
  capacity_tenants INTEGER NOT NULL DEFAULT 40 CHECK (capacity_tenants > 0),
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'draining', 'offline')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cp_tenants (
  id             BIGSERIAL PRIMARY KEY,
  slug           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  cell_id        BIGINT NOT NULL REFERENCES cp_cells (id),
  cell_tenant_id BIGINT,
  plan           TEXT NOT NULL DEFAULT 'standard',
  status         TEXT NOT NULL DEFAULT 'provisioning',
  last_error     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cp_tenants_cell_idx ON cp_tenants (cell_id);

-- What the customer has bought. The control plane is the source; sync_state says whether the cell has the latest.
-- `removed` marks an entitlement to take away from the cell on the next sync, after which the row is deleted.
CREATE TABLE IF NOT EXISTS cp_entitlements (
  tenant_id   BIGINT NOT NULL REFERENCES cp_tenants (id) ON DELETE CASCADE,
  module_code TEXT NOT NULL,
  enabled     BOOLEAN NOT NULL DEFAULT TRUE,
  source      TEXT NOT NULL DEFAULT 'contract' CHECK (source IN ('contract', 'trial', 'operator')),
  valid_from  DATE,
  valid_to    DATE,
  sync_state  TEXT NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('pending', 'synced', 'failed')),
  synced_at   TIMESTAMPTZ,
  removed     BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, module_code)
);

CREATE TABLE IF NOT EXISTS cp_usage_daily (
  tenant_id   BIGINT NOT NULL REFERENCES cp_tenants (id) ON DELETE CASCADE,
  module_code TEXT NOT NULL,
  metric      TEXT NOT NULL,
  day         DATE NOT NULL,
  value       DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (tenant_id, module_code, metric, day)
);

CREATE TABLE IF NOT EXISTS cp_events (
  id        BIGSERIAL PRIMARY KEY,
  at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  tenant_id BIGINT,
  cell_id   BIGINT,
  action    TEXT NOT NULL,
  detail    JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS cp_events_tenant_idx ON cp_events (tenant_id, id DESC);

-- A customer's status may also be 'moving' (between cells). Applied as ALTERs so a catalogue created earlier is brought up to date.
ALTER TABLE cp_tenants DROP CONSTRAINT IF EXISTS cp_tenants_status_check;
ALTER TABLE cp_tenants ADD CONSTRAINT cp_tenants_status_check CHECK (status IN ('provisioning', 'active', 'suspended', 'failed', 'moving'));

-- Moving a customer from one cell to another. The data itself is moved by the backup tool (restore into the target cell); this records
-- the cut-over: the customer is suspended in the source cell while the data moves, then switched to the target cell, or put back.
CREATE TABLE IF NOT EXISTS cp_moves (
  id           BIGSERIAL PRIMARY KEY,
  tenant_id    BIGINT NOT NULL REFERENCES cp_tenants (id) ON DELETE CASCADE,
  from_cell_id BIGINT NOT NULL REFERENCES cp_cells (id),
  to_cell_id   BIGINT NOT NULL REFERENCES cp_cells (id),
  from_cell_tenant_id BIGINT,
  state        TEXT NOT NULL DEFAULT 'started' CHECK (state IN ('started', 'completed', 'cancelled')),
  note         TEXT NOT NULL DEFAULT '',
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS cp_moves_one_open ON cp_moves (tenant_id) WHERE state = 'started';
