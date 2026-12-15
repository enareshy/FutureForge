-- Data model phase 1, step 9 follow-up: size classes and their index limits are DATA an operator edits, not code.
--   * registry_size_classes: the classes (key, name, expression-index limit, order) and which one is the default. The rows below are
--     only the starting values; an operator changes, adds and removes them in Super Admin.
--   * registry_tenant_state.size_class: now NULL = the default class, or a key from the table (a foreign key, no fixed list).
-- Migration 0022 fixed the list S/M/L/XL in a CHECK constraint; that is removed here.
CREATE TABLE registry_size_classes (
  class_key text PRIMARY KEY CHECK (class_key ~ '^[A-Za-z][A-Za-z0-9_-]{0,15}$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  expression_index_limit integer NOT NULL CHECK (expression_index_limit >= 0),
  sort_order integer NOT NULL DEFAULT 0,
  is_default boolean NOT NULL DEFAULT false,
  updated_by text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX registry_size_classes_one_default ON registry_size_classes ((true)) WHERE is_default;

INSERT INTO registry_size_classes (class_key, name, expression_index_limit, sort_order, is_default) VALUES
  ('S', 'Small', 3, 10, true),
  ('M', 'Medium', 5, 20, false),
  ('L', 'Large', 8, 30, false),
  ('XL', 'Extra large (regulated, dedicated)', 12, 40, false);

ALTER TABLE registry_tenant_state DROP CONSTRAINT registry_tenant_state_size_class_check;
ALTER TABLE registry_tenant_state ALTER COLUMN size_class DROP NOT NULL;
ALTER TABLE registry_tenant_state ALTER COLUMN size_class DROP DEFAULT;
UPDATE registry_tenant_state SET size_class = NULL WHERE size_class = 'S'; -- 'S' was only the old fixed default
ALTER TABLE registry_tenant_state
  ADD CONSTRAINT registry_tenant_state_size_class_fk FOREIGN KEY (size_class) REFERENCES registry_size_classes (class_key) ON UPDATE CASCADE ON DELETE RESTRICT;
