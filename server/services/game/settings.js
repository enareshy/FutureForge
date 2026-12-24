// The settings of the game-first UI (D14 to D23). Every default decision of the build is one of these, so a customer can change it (docs/game-ui-PROGRESS.md
// lists them). Plain JavaScript (config.js imports it at start-up, before any TypeScript module loads).
import { readFileSync } from "node:fs";

const PLACES = JSON.parse(readFileSync(new URL("./places.json", import.meta.url), "utf8")).places;
const tenant = (key, value_type, default_value, description, extra = {}) => ({ key, value_type, default_value, scopes: ["system", "tenant"], system_only: 0, feature: "ui", description, ...extra });

export const GAME_DEFINITIONS = [
  ...PLACES.flatMap((p) => [
    tenant(`places.${p.key}.name`, "string", p.name, `Place: the name of the ${p.name} (one of the ten departments in the factory view)`),
    tenant(`places.${p.key}.helper_name`, "string", p.helper_name, `Place: the name of the ${p.name}'s helper`),
    tenant(`places.${p.key}.helper_color`, "string", p.helper_color, `Place: the colour of the ${p.name}'s helper (#RRGGBB)`),
  ]),
];
