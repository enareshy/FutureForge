-- D8 plant world: the floor-plan picture a customer lays under a factory node as the ground texture of the 3D view (one per node).
-- It is small by design (the screen downsizes it before sending, and the server caps it), so it lives with the customer's data; metadata.layout on the
-- nodes and machines stays the place of the layout itself.
CREATE TABLE floor_plan_images (
  tenant_id bigint NOT NULL REFERENCES organizations(id),
  node_id bigint NOT NULL REFERENCES mes_factory_nodes(id) ON DELETE CASCADE,
  mime text NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp')),
  data bytea NOT NULL CHECK (octet_length(data) > 0 AND octet_length(data) <= 716800),
  width_m double precision CHECK (width_m IS NULL OR width_m > 0),
  depth_m double precision CHECK (depth_m IS NULL OR depth_m > 0),
  updated_by bigint REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, node_id)
);
