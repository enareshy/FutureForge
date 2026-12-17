// The words and colours of the living layer that are not 3D: states (with "waiting for material"), and what a person's task says.
export const STATE_COLORS = { running: "#2fb26b", idle: "#9aa5b1", setup: "#e3a21a", down: "#d64545", waiting: "#3b82f6" };
export const STATE_LABELS = { running: "Running", idle: "Idle", setup: "Setup", down: "Down", waiting: "Waiting for material" };

/** Traffic per area as 0-100 (the busiest area is 100), for tinting the floor. */
export function trafficHeat(traffic) {
  const top = Math.max(1, ...((traffic || []).map((t) => t.movements)));
  return new Map((traffic || []).map((t) => [t.node_id, Math.round((t.movements / top) * 100)]));
}

const TOP = { SITE: 0.05, AREA: 0.1, FLOOR: 0.1, LINE: 0.15, CELL: 0.2 };
export const WALK_TOP = 0.2;

/** The plan drawn flat for walking: areas, lines and cells become thin floor tiles (their 2 m slabs would block the aisles), machines stand on the floor. */
export function flatPlan(nodes, items) {
  return {
    nodes: nodes.map((n) => ({ ...n, z: 0, h: TOP[n.type] ?? 0.1 })),
    items: items.map((i) => ({ ...i, z: WALK_TOP })),
  };
}

/** The sentence a person's task shows in the side panel. */
export function taskText(person) {
  return person?.task?.text || "Nothing assigned";
}
