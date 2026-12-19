// Which animation clip a person plays for each thing they do (D9). Everything that decides "which clip for which action" is here, so a better clip set
// can be swapped in by changing this file only (and the list of clips scripts/build-people.mjs keeps).
//
// The people are the Quaternius Universal Base Characters (CC0) animated with clips from the Quaternius Universal Animation Library (CC0, the free
// "Standard" set). That set has no walking-while-carrying clip; pushing (a trolley) is the closest, so it stands in for "carry". The `poses` below are
// only the timing used for the simple shapes of far-away people and the simulation playback.
export const ACTIONS = ["idle", "walk", "carry", "work"];

/** The clip of each action, and the roles that do their work differently (maintenance kneels to fix, an inspector looks closely with a torch). */
export const clips = { idle: "Idle_Loop", walk: "Walk_Loop", carry: "Push_Loop", work: "Interact" };
export const roleClips = { maintenance: { work: "Fixing_Kneeling" }, inspector: { work: "Idle_Torch_Loop" } };

/** The clip a person of a role plays for an action (the operator's when the role has no clip of its own). */
export const clipFor = (role, action) => roleClips[role]?.[action] ?? clips[action] ?? clips.idle;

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
