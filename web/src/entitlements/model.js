// Presentation helpers for the edition entitlement explainer.
//
// Nothing here decides what is allowed. The server does, from the deployment ledger
// (deployment_features + deployment_profile): GET /api/deployment/capabilities returns every
// feature with `effective` and `reasons`, and the API itself refuses a request for a module the
// deployment is not entitled to. This file only turns those answers into customer wording, so
// there is no second edition matrix on the client.

// Customer-facing names for the server's reason codes. A feature may have several reasons.
//   cause: who controls it - "edition", "configuration" or "installation".
const REASONS = {
  edition_too_low: { cause: "edition", label: "Not included in your edition" },
  disabled_by_operator: { cause: "configuration", label: "Turned off by your deployment administrator" },
  mode_not_allowed: { cause: "installation", label: "Not offered for this type of installation" },
};

export const CAUSE_LABELS = {
  edition: "Edition",
  configuration: "Deployment configuration",
  installation: "Installation type",
};

export const CATEGORY_LABELS = {
  core: "Core platform",
  engineering: "Engineering",
  governance: "Governance & data",
  exchange: "Exchange & integration",
  operations: "Operations",
  modules: "Product modules",
  topology: "Installation options",
};

export function categoryLabel(code) {
  return CATEGORY_LABELS[code] || "Other";
}

/**
 * Explain one catalog entry from /api/deployment/capabilities.
 * `status` is "included" | "unavailable"; `causes` lists who controls an unavailable feature.
 */
export function explainFeature(feature, { editionName = "", modeName = "" } = {}) {
  if (!feature) return { status: "unknown", causes: [], lines: [], summary: "We couldn't check this." };
  if (feature.effective) {
    return { status: "included", causes: [], lines: [], summary: "Included in your deployment." };
  }
  const known = (feature.reasons || []).map((r) => REASONS[r]).filter(Boolean);
  const causes = [...new Set(known.map((r) => r.cause))];
  const lines = known.map((r) => {
    if (r.cause === "edition") {
      const needs = feature.required_edition ? ` It is part of the ${feature.required_edition} edition and above.` : "";
      return `${editionName ? `Your ${editionName} edition doesn't include it.` : r.label + "."}${needs}`;
    }
    if (r.cause === "installation") {
      return modeName ? `It isn't offered for ${modeName} installations.` : `${r.label}.`;
    }
    return `${r.label}.`;
  });
  return {
    status: "unavailable",
    causes,
    lines,
    summary: lines.length ? lines.join(" ") : "Not available in your deployment.",
  };
}

/** Group catalog entries by category (stable order from the server) with counts. */
export function groupCatalog(catalog = []) {
  const groups = new Map();
  for (const f of catalog) {
    if (!groups.has(f.category)) groups.set(f.category, { category: f.category, label: categoryLabel(f.category), items: [] });
    groups.get(f.category).items.push(f);
  }
  return [...groups.values()].map((g) => ({ ...g, included: g.items.filter((i) => i.effective).length }));
}

/** Flatten NAV_SECTIONS-style definitions to [{ to, feature }] for the items bound to a feature. */
export function featureRoutes(sections = []) {
  const out = [];
  for (const section of sections) {
    for (const item of section.items || []) if (item.feature) out.push({ to: item.to, feature: item.feature });
    for (const group of section.groups || []) {
      for (const item of group.items || []) if (item.feature) out.push({ to: item.to, feature: item.feature });
    }
  }
  return out;
}

/** The feature a path belongs to, if any (longest matching route prefix wins). */
export function featureForPath(pathname, routes) {
  let best = null;
  for (const r of routes) {
    const hit = pathname === r.to || pathname.startsWith(`${r.to}/`);
    if (hit && (!best || r.to.length > best.to.length)) best = r;
  }
  return best ? best.feature : null;
}

/**
 * Is this path known to be unavailable? Mirrors the navigation rule: only an explicit `false`
 * from the server's resolved features counts. Missing or unreadable data returns false here (the
 * page is simply shown) because the API stays authoritative and will answer for itself.
 */
export function isPathUnavailable(pathname, routes, features) {
  if (!features) return false;
  const feature = featureForPath(pathname, routes);
  return Boolean(feature) && features[feature] === false;
}
