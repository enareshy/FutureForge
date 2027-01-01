// One way around the product (D22): the ten places and the Control room, each with its main route and the routes it owns; Orders, Quests, Search and
// Ask are in the top bar for everyone. Every route of the app belongs to exactly one of them (a test holds App.jsx to this). The places' names are the
// customer's (places.<key>.name); the keys and routes are here. The table follows the design's artboard 6.
export type Owner = "sales" | "engineering" | "planning" | "buying" | "receiving" | "stores" | "shop_floor" | "quality" | "maintenance" | "shipping" | "control_room" | "top_bar";

export interface NavPlace { key: Owner; name: string; main: string; owns: string[] }

/** In order: the first rule whose path matches owns the route. A rule ending in "/*" owns the path and everything under it. */
export const NAV_PLACES: NavPlace[] = [
  { key: "top_bar", name: "Everywhere", main: "/", owns: ["/", "/quests", "/orders", "/orders/:ref", "/me", "/account", "/team", "/events/:alertId", "/my-work", "/workflows", "/notifications", "/search", "/search/foundation", "/ai/chat", "/apps", "/edition"] },
  {
    key: "control_room", name: "Control room", main: "/control-room",
    owns: [
      "/control-room", "/tenants", "/platform", "/deployment", "/onboarding", "/explorer", "/objects/*", "/digital-thread", "/traceability", "/sample-panel",
      "/users/*", "/groups/*", "/roles/*", "/access", "/permissions", "/authorization", "/security", "/authentication", "/policy", "/sessions", "/mfa",
      "/organizations/*", "/configuration", "/metadata", "/properties", "/personas", "/registry", "/relationship-types", "/lifecycles", "/workflows/templates",
      "/numbering", "/versioning", "/files/admin", "/content/admin", "/search/admin", "/audit", "/data-governance", "/data-catalog", "/glossary",
      "/data-lifecycle", "/reference-data", "/data-exchange", "/migration", "/integration", "/events", "/notifications/admin", "/delivery/admin",
      "/jobs/*", "/observability", "/ai", "/ai/search", "/ai/knowledge", "/ai/jobs", "/ai/agents/*", "/ai/graph", "/ai/product", "/ai/models",
      "/ai/experiments", "/ai/evaluations", "/ai/usage", "/ai/events", "/ai/audit", "/mes-setup", "/planning/settings", "/procurement/setup",
      "/procurement/approval-setup", "/procurement/settings",
    ],
  },
  { key: "sales", name: "Sales office", main: "/quotes", owns: ["/projects/*", "/quotes/*", "/planning/demand"] },
  { key: "engineering", name: "Engineering lab", main: "/pdm", owns: ["/pdm", "/bom", "/change", "/requirements", "/requirement-pdm", "/requirement-manufacturing", "/verification-validation", "/classification", "/standards-exchange", "/control-tower/engineering", "/files/*", "/content"] },
  { key: "planning", name: "Planning tower", main: "/planning/workbench", owns: ["/planning/*", "/schedule", "/factory", "/simulation", "/world", "/control-tower", "/analytics", "/reporting"] },
  { key: "receiving", name: "Receiving dock", main: "/procurement/dock", owns: ["/procurement/dock", "/procurement/receiving"] },
  { key: "buying", name: "Buying gate", main: "/procurement/orders", owns: ["/procurement/*"] },
  { key: "stores", name: "Stores", main: "/stock", owns: ["/stock", "/trace"] },
  { key: "shop_floor", name: "Shop floor", main: "/production", owns: ["/production", "/shop-floor", "/plans", "/operators", "/assign-jobs", "/factory/structure", "/manufacturing"] },
  { key: "quality", name: "Quality lab", main: "/manufacturing-quality", owns: ["/quality", "/manufacturing-quality", "/ai/manufacturing-quality"] },
  { key: "maintenance", name: "Maintenance bay", main: "/service", owns: ["/service", "/predictive-intelligence", "/ai/predictive"] },
  { key: "shipping", name: "Shipping yard", main: "/dispatch", owns: ["/dispatch"] },
];

const matches = (rule: string, path: string) => {
  if (rule.endsWith("/*")) { const base = rule.slice(0, -2); return path === base || path.startsWith(`${base}/`); }
  if (rule.includes("/:")) { const re = new RegExp(`^${rule.replace(/:[^/]+/g, "[^/]+")}$`); return re.test(path); }
  return rule === path;
};

/** The place (or the Control room, or the top bar) a route belongs to; a query string is ignored. Null for a route nobody owns. */
export function ownerOf(path: string): Owner | null {
  const p = path.split("?")[0] || "/";
  // the Control room's exact rules come before the places' wider ones (/procurement/settings is set-up, not buying)
  const exact = NAV_PLACES.find((pl) => pl.owns.some((r) => !r.endsWith("/*") && matches(r, p)));
  if (exact) return exact.key;
  const wide = NAV_PLACES.find((pl) => pl.owns.some((r) => r.endsWith("/*") && matches(r, p)));
  return wide ? wide.key : null;
}

/** Every owner whose rules match a route: exactly one for every route of the app (the D22 test). */
export function ownersOf(path: string): Owner[] {
  const p = path.split("?")[0] || "/";
  const exact = NAV_PLACES.filter((pl) => pl.owns.some((r) => !r.endsWith("/*") && matches(r, p))).map((pl) => pl.key);
  if (exact.length) return exact;
  return NAV_PLACES.filter((pl) => pl.owns.some((r) => r.endsWith("/*") && matches(r, p))).map((pl) => pl.key);
}

export const isControlRoom = (path: string) => ownerOf(path) === "control_room";
