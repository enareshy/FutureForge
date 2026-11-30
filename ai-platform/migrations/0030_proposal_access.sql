-- 0030_proposal_access.sql — department access to Copilot action proposals.
--
-- A proposal (for example one raised by the proposal scanner) is about a synced enterprise record. It names that record
-- so the reader's department scope (migration 0029) can hide proposals about records the reader may not open.
-- Proposals not tied to a record (access_type NULL) stay visible to everyone in the tenant, as before.

ALTER TABLE ai.copilot_actions ADD COLUMN IF NOT EXISTS access_type text;
ALTER TABLE ai.copilot_actions ADD COLUMN IF NOT EXISTS access_id   text;

DROP POLICY IF EXISTS access_scope ON ai.copilot_actions;
CREATE POLICY access_scope ON ai.copilot_actions AS RESTRICTIVE FOR SELECT TO PUBLIC
  USING (access_type IS NULL OR ai.access_allows(access_type, access_id));
