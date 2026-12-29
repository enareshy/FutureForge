import { toMajor } from "../currency.js";

// Shapes for the requisition screens: the empty line, the form <-> server body, and the colour of a status kind.
// The server decides statuses, approval routes and who may act; nothing here decides for it.

export const EMPTY_LINE = { kind: "ITEM", item: "", description: "", quantity: "1", uom: "EA", price: "", currency: "", vendor: "" };
export const EMPTY_FORM = { title: "", need_by: "", cost_centre: "", project: "", reason: "", lines: [{ ...EMPTY_LINE }] };
export const DECISION_VERBS = ["approve", "reject", "return"];

// The "Open" view: the same statuses the home card "Purchase requests open" counts (server/services/personas/cards.ts OPEN_REQUISITIONS).
export const OPEN_STATUSES = "SUBMITTED,APPROVED,IN_REVIEW,PENDING";

export const VIEWS = [
  { key: "mine", label: "My requisitions" },
  { key: "open", label: "Open" },
  { key: "waiting", label: "Waiting for me" },
  { key: "all", label: "All" },
  { key: "templates", label: "Templates" },
];

// Status kinds come from the workflow engine: start, working, decision, approved, done, closed-negative.
export const KIND_TONE = { start: "neutral", working: "info", decision: "attention", approved: "good", done: "good", "closed-negative": "alert" };
export const toneOfKind = (kind) => KIND_TONE[kind] || "neutral";

export const STAGE_STEP = { approved: "done", pending: "current" };
export const STAGE_WORD = { approved: "Approved", pending: "Waiting", rejected: "Rejected", returned: "Returned", superseded: "Replaced" };

export const toPayload = (form) => ({
  ...(form.version != null ? { expected_version: form.version } : {}),
  title: form.title,
  need_by: form.need_by || null,
  cost_centre: form.cost_centre || null,
  project: form.project,
  reason: form.reason,
  source_kind: form.lines.length && form.lines.every((l) => l.kind === "SERVICE") ? "SERVICE" : "MANUAL",
  lines: form.lines.map((l) => ({
    kind: l.kind,
    ...(l.kind === "ITEM" ? { item: l.item } : {}),
    description: l.description,
    quantity: Number(l.quantity),
    uom: l.uom || "EA",
    price: l.price === "" ? 0 : Number(l.price),
    ...(l.currency ? { currency: l.currency.toUpperCase() } : {}),
    ...(l.vendor ? { suggested_vendor: l.vendor } : {}),
  })),
});

export const fromView = (view) => ({
  // the version opened: saved back with the changes, so a save over someone else's newer one is refused instead of losing it
  version: view.version ?? null,
  title: view.title,
  need_by: view.need_by || "",
  cost_centre: view.cost_centre?.code || "",
  project: view.project || "",
  reason: view.reason || "",
  lines: (view.lines || []).map((l) => ({ kind: l.kind, item: l.item_number || "", description: l.description, quantity: String(l.quantity), uom: l.uom, price: String(toMajor(l.price_minor, l.currency)), currency: l.currency, vendor: l.vendor_code || "" })),
});

/** What is plainly missing before saving; the server checks everything again. */
export function formProblems(form) {
  const problems = [];
  if (!form.title.trim()) problems.push("Give the requisition a title.");
  const lines = form.lines.filter((l) => l.item.trim() || l.description.trim());
  if (!lines.length) problems.push("Add at least one line with an item or a description.");
  form.lines.forEach((l, i) => {
    if ((l.item.trim() || l.description.trim()) && !(Number(l.quantity) > 0)) problems.push(`Line ${i + 1} needs a quantity above zero.`);
  });
  return problems;
}

/** The typed estimate: quantity × price per line, when every priced line is in one currency. */
export function estimate(lines) {
  const priced = lines.filter((l) => l.price !== "" && Number(l.quantity) > 0);
  if (!priced.length) return null;
  const currencies = new Set(priced.map((l) => (l.currency || "").toUpperCase()));
  if (currencies.size > 1) return null;
  return { amount: priced.reduce((s, l) => s + Number(l.quantity) * Number(l.price), 0), currency: [...currencies][0] };
}
