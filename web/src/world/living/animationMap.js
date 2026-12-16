// What a person's pose is called for each thing they do (D9). Everything that decides "which clip for which action" is here, so a better clip set
// can be swapped in by changing this file only.
//
// The characters are drawn from a small built-in skeleton (see Characters3D.jsx): a pose is a function of time that returns the angles of its
// joints. To use rigged GLB characters instead (for example the CC0 Quaternius Universal Base Characters with the Universal Animation Library),
// put the files in web/public/people/ and set `clips` to the clip names they contain; `pose` is then ignored.
export const ACTIONS = ["idle", "walk", "carry", "work"];

/** The clip name of each action in a GLB animation library (Quaternius Universal Animation Library names), used when GLB characters are present. */
export const clips = { idle: "Idle_Loop", walk: "Walk_Loop", carry: "Walk_Carry_Loop", work: "Interact" };

const swing = (t, speed, amount) => Math.sin(t * speed) * amount;

/** Joint angles (radians) of the built-in skeleton for each action at time `t` seconds. */
export const poses = {
  idle: (t) => ({ armL: swing(t, 1.4, 0.05), armR: -swing(t, 1.4, 0.05), legL: 0, legR: 0, bob: swing(t, 1.4, 0.01), lean: 0 }),
  walk: (t) => ({ armL: swing(t, 7, 0.7), armR: -swing(t, 7, 0.7), legL: -swing(t, 7, 0.6), legR: swing(t, 7, 0.6), bob: Math.abs(swing(t, 7, 0.04)), lean: 0.05 }),
  carry: (t) => ({ armL: -1.1, armR: -1.1, legL: -swing(t, 6, 0.45), legR: swing(t, 6, 0.45), bob: Math.abs(swing(t, 6, 0.03)), lean: -0.04 }),
  work: (t) => ({ armL: -0.9 + swing(t, 5, 0.35), armR: -0.9 - swing(t, 5, 0.35), legL: 0, legR: 0, bob: swing(t, 5, 0.01), lean: 0.18 }),
};
export const poseOf = (action, t) => (poses[action] || poses.idle)(t);

/** The colour of each role's shirt. */
export const ROLE_COLORS = { operator: "#2f7fd6", forklift: "#e08a1a", inspector: "#8a4bd0", maintenance: "#d64545" };
export const roleColor = (role) => ROLE_COLORS[role] || ROLE_COLORS.operator;
export const ROLE_LABELS = { operator: "Operator", forklift: "Forklift driver", inspector: "Inspector", maintenance: "Maintenance" };
