-- D7 shop floor and dispatch with customer forms.
--   * mes_operation_steps.quality_check: the process plan marks the steps where the operation's characteristics are measured; such a step is
--     completed only when every mandatory characteristic has a measurement in the execution.
--   * mes_execution_steps.outcome / reason: a step is DONE, or NOT_DONE with the reason the operator gave. A NOT_DONE step blocks the steps after it
--     until it is done (or the operation is ended by someone who may override); marking it done later replaces the row.
--   * mes_dispatch_lists.form_values: what the people filling the customer's form typed (pallet labels, net weight, certificate numbers ...), by field key.
--     The form itself (which fields, in what order) is a registry definition of kind 'form', so a customer's layout is data an admin edits, not code.
ALTER TABLE mes_operation_steps ADD COLUMN IF NOT EXISTS quality_check boolean NOT NULL DEFAULT false;
ALTER TABLE mes_execution_steps ADD COLUMN IF NOT EXISTS outcome text NOT NULL DEFAULT 'DONE' CHECK (outcome IN ('DONE', 'NOT_DONE'));
ALTER TABLE mes_execution_steps ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT '';
ALTER TABLE mes_dispatch_lists ADD COLUMN IF NOT EXISTS form_values jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE registry_definitions DROP CONSTRAINT registry_definitions_kind_check;
ALTER TABLE registry_definitions ADD CONSTRAINT registry_definitions_kind_check CHECK (kind IN ('type', 'attribute', 'value_list', 'lifecycle', 'relationship_type', 'view', 'overlay', 'numbering', 'extension_point', 'form'));
