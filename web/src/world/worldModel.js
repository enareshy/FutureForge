// What the plant world shows about machines: the colour and words of each state, the badge, the heat, and how a live state joins the layout.
export const STATES = {
  running: { label: "Running", color: "#2fb26b" },
  idle: { label: "Idle", color: "#9aa5b1" },
  setup: { label: "Setup", color: "#e3a21a" },
  down: { label: "Down", color: "#d64545" },
  waiting: { label: "Waiting for material", color: "#3b82f6" },
};
export const stateOf = (machine) => STATES[machine?.state] || STATES.idle;

/** The text of a badge: what the machine is doing, what is waiting, and how loaded its work centre is. */
export function badgeOf(machine) {
  const s = stateOf(machine);
  return {
    state: machine?.state || "idle",
    label: s.label,
    color: s.color,
    job: machine?.job ? `${machine.job.work_order} · ${machine.job.operation}` : machine?.next ? `Next: ${machine.next.work_order}` : "No job",
    queue: Number(machine?.queue || 0),
    load: Math.round(Number(machine?.load_percent || 0)),
    late: Boolean(machine?.late),
  };
}

/** Heat from 0 (cool) to 1 (hot) for a load percentage: full at 100% and over. */
export const heatOf = (load) => Math.max(0, Math.min(1, Number(load || 0) / 100));

/** A colour for the heat map: green through amber to red. */
export function heatColor(load) {
  const h = heatOf(load);
  const from = h < 0.5 ? [47, 178, 107] : [227, 162, 26];
  const to = h < 0.5 ? [227, 162, 26] : [214, 69, 69];
  const t = h < 0.5 ? h / 0.5 : (h - 0.5) / 0.5;
  const mix = from.map((c, i) => Math.round(c + (to[i] - c) * t));
  return `rgb(${mix.join(",")})`;
}

/** Live machines by resource id. */
export const byResource = (machines) => new Map((machines || []).map((m) => [m.resource_id, m]));

/** The one thing a person of a persona can do about a machine, from what the machine is doing. */
export function actionFor(persona, machine) {
  if (!machine) return null;
  if (persona === "operator") return machine.next && machine.state !== "down" ? { key: "start", label: `Start ${machine.next.work_order} ${machine.next.operation}` } : null;
  if (persona === "maintenance") return machine.state === "down" ? { key: "restore", label: "Back in service" } : { key: "fault", label: "Report a fault" };
  return { key: "preview", label: "Open a plan preview" };
}

/** Which of the three actions a persona gets, from its code (anyone else is offered the plan preview). */
export const personaOf = (code) => (code === "operator" ? "operator" : code === "maintenance" ? "maintenance" : "planner");

/** Whether this browser can draw WebGL (the 3D view); when it cannot, the screen shows the 2D plan. */
export function webglAvailable(doc = typeof document === "undefined" ? null : document) {
  if (!doc) return false;
  try {
    const canvas = doc.createElement("canvas");
    const gl = canvas.getContext && (canvas.getContext("webgl2") || canvas.getContext("webgl"));
    gl?.getExtension?.("WEBGL_lose_context")?.loseContext?.(); // give the probe's context back at once; browsers keep only a handful
    return Boolean(gl);
  } catch {
    return false;
  }
}
