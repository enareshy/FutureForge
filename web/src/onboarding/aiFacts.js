import { ai } from "../aiApi.js";

function totalOf(page) {
  if (!page) return null;
  if (typeof page.meta?.total === "number") return page.meta.total;
  if (typeof page.total === "number") return page.total;
  return Array.isArray(page.items) ? page.items.length : null;
}

function sum(stats, keys) {
  if (!stats) return null;
  let total = 0;
  for (const key of keys) total += Number(stats[key]) || 0;
  return total;
}

// What the AI service can currently tell us. Every count is a number, or null
// when it could not be read (service down, no permission). Callers must treat
// null as "unknown", never as zero.
export async function loadAiFacts() {
  const [caps, sources, items, quality, manufacturing] = await Promise.allSettled([
    ai.capabilities(),
    ai.sources({ limit: 1 }),
    ai.productItems({ limit: 1 }),
    ai.qualityStats(),
    ai.manufacturingStats(),
  ]);
  const value = (r) => (r.status === "fulfilled" ? r.value : null);
  const capsValue = value(caps);
  const models = Array.isArray(capsValue?.models) ? capsValue.models : [];
  const qualityTotal = sum(value(quality), ["issues", "inspections", "actions"]);
  const manufacturingTotal = sum(value(manufacturing), ["plants", "processes", "operations"]);
  return {
    reachable: caps.status === "fulfilled",
    mockOnly: models.length > 0 && models.every((m) => m.is_mock),
    sources: totalOf(value(sources)),
    productItems: totalOf(value(items)),
    quality:
      qualityTotal === null && manufacturingTotal === null
        ? null
        : (qualityTotal || 0) + (manufacturingTotal || 0),
  };
}
