-- Data model phase 1, step 9 follow-up: the expression-index limit varies by customer size class.
--   * registry_tenant_state.size_class: S, M, L or XL (docs/PLATFORM_SIZING_AND_ORCHESTRATION.md); the default limit comes from it.
--   * registry_tenant_state.expression_index_limit: an operator's own number for one customer (plan), or NULL to use the class default.
--   * registry_versions.warnings: what the registry warned about when the version was published (a warning does not stop a publish,
--     it is recorded).
ALTER TABLE registry_tenant_state
  ADD COLUMN size_class text NOT NULL DEFAULT 'S' CHECK (size_class IN ('S', 'M', 'L', 'XL')),
  ADD COLUMN expression_index_limit integer CHECK (expression_index_limit IS NULL OR expression_index_limit >= 0);

ALTER TABLE registry_versions ADD COLUMN warnings jsonb NOT NULL DEFAULT '[]'::jsonb;
