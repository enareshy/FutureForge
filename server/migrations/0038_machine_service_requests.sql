-- Maintenance requests for machines (scenario run S6): a service request is for a finished unit in the field (a serial) or for one of the
-- factory's own resources (a machine, tool, fixture or gauge), never both. Existing rows all name a serial, so the check holds for them.
ALTER TABLE mes_service_requests ALTER COLUMN serial_id DROP NOT NULL;
ALTER TABLE mes_service_requests ADD COLUMN resource_id bigint REFERENCES mes_resources(id) ON DELETE RESTRICT;
ALTER TABLE mes_service_requests ADD CONSTRAINT mes_service_requests_one_subject CHECK ((serial_id IS NULL) <> (resource_id IS NULL));
CREATE INDEX IF NOT EXISTS mes_service_requests_resource_idx ON mes_service_requests (resource_id) WHERE resource_id IS NOT NULL;
