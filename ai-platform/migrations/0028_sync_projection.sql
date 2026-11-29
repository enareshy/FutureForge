-- 0028_sync_projection.sql — projection bookkeeping for ai.sync_inbox.
--
-- Additive only. The sync projector (workers/sync_projector.py) claims `received` rows, applies
-- them to the AI product/graph tables and records the outcome:
--   * snapshot   bounded object snapshot attached by the enterprise `ai.forward` handler, so the AI
--                platform never needs an enterprise credential to read the changed object
--   * attempts   claim count; rows that keep failing are parked as `failed`, not retried forever
--   * claimed_at lease timestamp for the `processing` state (stale leases are reclaimed)
-- `processing` is added to the status check.

ALTER TABLE ai.sync_inbox ADD COLUMN IF NOT EXISTS snapshot   jsonb;
ALTER TABLE ai.sync_inbox ADD COLUMN IF NOT EXISTS attempts   integer     NOT NULL DEFAULT 0;
ALTER TABLE ai.sync_inbox ADD COLUMN IF NOT EXISTS claimed_at timestamptz;

ALTER TABLE ai.sync_inbox DROP CONSTRAINT IF EXISTS sync_inbox_status_chk;
ALTER TABLE ai.sync_inbox ADD CONSTRAINT sync_inbox_status_chk
  CHECK (status IN ('received', 'processing', 'projected', 'failed', 'skipped'));

-- Lease reclaim scan.
CREATE INDEX IF NOT EXISTS sync_inbox_processing_idx
  ON ai.sync_inbox (claimed_at) WHERE status = 'processing';
