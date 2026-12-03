// Pure helpers for the analytics page: the query for a period and filters, and how figures are shown. The server works every figure out.

export const GROUPS = [
  ["day", "Day"],
  ["machine", "Machine"],
  ["operation", "Operation"],
  ["work_order", "Work order"],
];
export const PRESETS = [
  [7, "Last 7 days"],
  [30, "Last 30 days"],
  [90, "Last 90 days"],
];
export const DOWNTIME_LABEL = {
  SETUP: "Setup",
  WAITING_MATERIAL: "Waiting for material",
  WAITING_MACHINE: "Waiting for machine",
  MAINTENANCE: "Maintenance",
  OTHER: "Other",
};

/** The query string for the page's choices. `days` is a preset; dates (YYYY-MM-DD) override it. */
export function analyticsQuery({ days = 30, from = "", to = "", group = "day", work_order = "", operation = "", machine = "" } = {}, now = new Date()) {
  const p = new URLSearchParams();
  if (from || to) {
    if (from) p.set("from", from);
    if (to) p.set("to", to);
  } else {
    p.set("from", new Date(now.getTime() - Number(days) * 86_400_000).toISOString());
    p.set("to", now.toISOString());
  }
  p.set("group_by", group);
  for (const [k, v] of [["work_order", work_order], ["operation", operation], ["machine", machine]]) if (String(v).trim()) p.set(k, String(v).trim());
  return `?${p.toString()}`;
}

/** A fraction as a percentage; a figure the server could not work out (null) as a dash. */
export const percent = (x) => (x == null ? "–" : `${Math.round(x * 1000) / 10}%`);
export const minutesText = (m) => {
  if (m == null) return "–";
  if (m < 90) return `${Math.round(m * 10) / 10} min`;
  return `${Math.round((m / 60) * 10) / 10} h`;
};

/** Words for the OEE band, so colour is never the only signal. */
export function oeeBand(oee) {
  if (oee == null) return "no data";
  if (oee >= 0.85) return "world class";
  if (oee >= 0.6) return "typical";
  return "low";
}

/** The part of OEE that costs the most (the lowest of availability, performance, quality), or null when none can be worked out. */
export function weakestPart(t) {
  const parts = [["availability", t.availability], ["performance", t.performance], ["quality", t.quality]].filter(([, v]) => v != null);
  if (!parts.length) return null;
  return parts.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
}

/** Bars for a list: each value's share of the largest. */
export function shares(list, field) {
  const max = Math.max(0, ...list.map((x) => Number(x[field]) || 0));
  return list.map((x) => ({ ...x, share: max > 0 ? (Number(x[field]) || 0) / max : 0 }));
}
