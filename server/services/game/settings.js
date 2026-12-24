// The settings of the game-first UI (D14 to D23). Every default decision of the build is one of these, so a customer can change it (docs/game-ui-PROGRESS.md
// lists them). Plain JavaScript (config.js imports it at start-up, before any TypeScript module loads).
import { readFileSync } from "node:fs";

const PLACES = JSON.parse(readFileSync(new URL("./places.json", import.meta.url), "utf8")).places;
const tenant = (key, value_type, default_value, description, extra = {}) => ({ key, value_type, default_value, scopes: ["system", "tenant"], system_only: 0, feature: "ui", description, ...extra });

export const GAME_DEFINITIONS = [
  // D16: the factory as home
  tenant("home.factory", "boolean", "1", "Home: every persona opens into the factory with its places (off: each persona lands on its own home page instead)"),
  tenant("home.site", "string", "", "Home: the site the factory home shows (its id or code); empty means the first site with a published layout"),
  tenant("home.view", "string", "auto", "Home: how the factory is drawn: auto (3D where the device has WebGL2 and passes a quick speed check, else flat), flat or 3d"),
  // D18: event quests
  tenant("planning.event_runs", "number", "100", "Events: how many simulated runs \"Play 30 days forward\" makes for each move (the same seeds for every move)", { min_value: "1", max_value: "1000", feature: "advanced_planning" }),
  tenant("planning.event_seed", "number", "1", "Events: the first seed of the simulated runs (run n uses seed + n), so every move is played against the same days", { min_value: "1", max_value: "1000000", feature: "advanced_planning" }),
  tenant("planning.event_days", "number", "30", "Events: how many days forward the moves are played", { min_value: "1", max_value: "60", feature: "advanced_planning" }),
  // D21: levels, rewards and team scores
  tenant("game.enabled", "boolean", "0", "Game: points, levels, rewards and the team scores on the screens (off for a new customer until its administrator turns them on; the sample company has them on)"),
  tenant("game.levels", "boolean", "1", "Game: each person's private level in their own role (only shown to that person)"),
  tenant("game.level_curve", "json", "", "Game: the points each level needs, growing, e.g. [100, 250, 500, 1000] (empty: the built-in curve)"),
  tenant("game.rewards", "json", "", "Game: the reward table for work that is not a daily mission (empty: the built-in table in missions.json)"),
  // D23: the helpers' first five suggestions (recommend only)
  tenant("helpers.every_minutes", "number", "15", "Helpers: how often each helper looks for something to suggest (minutes)", { min_value: "1", max_value: "1440" }),
  tenant("helpers.oee_target", "number", "0.65", "Helpers: the machine effectiveness below which the shop floor's helper points at today's biggest loss (0 to 1)", { min_value: "0", max_value: "1" }),
  tenant("helpers.policy.resequence_work_orders", "boolean", "0", "Helpers: let a helper re-sequence work orders within a policy without a person (off; not active: needs its own policy step)", { system_only: 0 }),
  tenant("helpers.policy.hold_maintenance_until_part", "boolean", "0", "Helpers: let a helper hold a maintenance work order until its spare part is reserved (off; not active: needs its own policy step)", { system_only: 0 }),
  // D17: helpers
  tenant("helpers.enabled", "boolean", "1", "Helpers: AI suggestions are said by the department's helper (off: they show as plain suggestions)"),
  tenant("helpers.style", "string", "characters", "Helpers: characters (a helper character per department) or plain (the department's name and a neutral icon)"),
  tenant("helpers.renaming", "boolean", "0", "Helpers: let the customer's administrator rename the helpers and pick their colours (off by default)"),
  ...PLACES.flatMap((p) => [
    tenant(`places.${p.key}.name`, "string", p.name, `Place: the name of the ${p.name} (one of the ten departments in the factory view)`),
    tenant(`places.${p.key}.helper_name`, "string", p.helper_name, `Place: the name of the ${p.name}'s helper`),
    tenant(`places.${p.key}.helper_color`, "string", p.helper_color, `Place: the colour of the ${p.name}'s helper (#RRGGBB)`),
  ]),
];
