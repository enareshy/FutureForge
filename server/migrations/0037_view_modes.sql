-- The view each person chose (after D23): the factory view (the game-first UI, the default when there is no row) or the classic view (the full sidebar
-- menu). One row per person and customer; written only by that person, through PUT /api/personas/view-mode. Every write also writes an outbox event
-- (GameViewModeChosen) through the domain event emitter.
CREATE TABLE user_view_modes (
  tenant_id bigint NOT NULL REFERENCES organizations(id),
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('factory', 'classic')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);
