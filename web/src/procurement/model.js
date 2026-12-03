// Pure helpers for the Procurement page: labels, what a sourcing event in each state allows, and the bodies of what people type. The server holds every
// rule (only qualified vendors, every bid reviewed, the approver is not the recommender); this checks the obvious mistakes first.

export const EVENT_LABEL = { DRAFT: "Draft", RFP_ISSUED: "RFP issued", UNDER_REVIEW: "Under review", RECOMMENDED: "Recommended", APPROVED: "Approved", AWARDED: "Awarded", CANCELLED: "Cancelled" };
export const VENDOR_LABEL = { CANDIDATE: "Candidate", QUALIFIED: "Qualified", SUSPENDED: "Suspended", DISQUALIFIED: "Disqualified" };
export const AGREEMENT_LABEL = { DRAFT: "Draft", SENT: "Sent to ERP", EXECUTED: "Executed", CANCELLED: "Cancelled" };

/** The steps open to an event in this state (who may take them is decided by the server). */
export function stepsOf(status) {
  return {
    edit: status === "DRAFT",
    bidders: status === "DRAFT",
    issue: status === "DRAFT",
    bid: status === "RFP_ISSUED",
    close: status === "RFP_ISSUED",
    review: status === "UNDER_REVIEW",
    recommend: status === "UNDER_REVIEW",
    decide: status === "RECOMMENDED",
    award: status === "APPROVED",
    cancel: !["AWARDED", "CANCELLED"].includes(status),
  };
}

/** Lines typed as `ITEM=QUANTITY`, one per line. */
export function parseLines(text, field = "quantity") {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [item, value] = line.split(/[=:]/).map((s) => s.trim());
      return { item, [field]: Number(value) };
    });
}

export function buildEventBody(form) {
  const errors = [];
  if (!String(form.title || "").trim()) errors.push("Give the sourcing event a title.");
  const lines = parseLines(form.lines);
  if (!lines.length) errors.push("List what is to be bought, one item per line, like BEARING-6204=200.");
  else if (lines.some((l) => !l.item || !(l.quantity > 0))) errors.push("Each line needs an item and a quantity above 0, like BEARING-6204=200.");
  if (errors.length) return { errors };
  const body = { title: form.title.trim(), scope: String(form.scope || "").trim(), lines };
  if (String(form.work_order || "").trim()) body.work_order = form.work_order.trim();
  return { body };
}

export function buildVendorBody(form) {
  const errors = [];
  if (!String(form.code || "").trim()) errors.push("Give the vendor a code.");
  if (!String(form.name || "").trim()) errors.push("Give the vendor a name.");
  if (errors.length) return { errors };
  return { body: { code: form.code.trim(), name: form.name.trim(), contact: String(form.contact || "").trim() } };
}

/** A bid: a price for every item of the event, typed as `ITEM=PRICE` one per line. */
export function buildBidBody(form, eventLines) {
  const errors = [];
  if (!form.vendor) errors.push("Choose the vendor that bid.");
  const priced = parseLines(form.prices, "unit_price");
  const have = new Map(priced.map((p) => [String(p.item).toLowerCase(), p]));
  const missing = (eventLines || []).filter((l) => !have.has(String(l.item_number).toLowerCase()));
  if (missing.length) errors.push(`Price every item: missing ${missing.map((m) => m.item_number).join(", ")}.`);
  if (priced.some((p) => !p.item || !(p.unit_price >= 0))) errors.push("Each price needs an item and a number from 0, like BEARING-6204=9.5.");
  const lead = form.lead_time_days === "" || form.lead_time_days === undefined ? undefined : Number(form.lead_time_days);
  if (lead !== undefined && !(lead >= 0)) errors.push("Lead time is a number of days.");
  if (errors.length) return { errors };
  return { body: { vendor: form.vendor, currency: String(form.currency || "INR").trim().toUpperCase() || "INR", ...(lead !== undefined ? { lead_time_days: lead } : {}), notes: String(form.notes || "").trim(), lines: priced } };
}

export function buildTechnicalBody(vendor, form) {
  const errors = [];
  if (form.acceptable === undefined || form.acceptable === null) errors.push("Say whether the bid is technically acceptable.");
  if (form.acceptable === false && String(form.note || "").trim().length < 3) errors.push("Say why the bid is not technically acceptable.");
  const score = form.score === "" || form.score === undefined ? null : Number(form.score);
  if (score !== null && !(score >= 0 && score <= 100)) errors.push("The score is from 0 to 100.");
  if (errors.length) return { errors };
  return { body: { vendor, acceptable: form.acceptable, ...(score !== null ? { score } : {}), note: String(form.note || "").trim() } };
}

export function buildRecommendBody(form) {
  const errors = [];
  if (!form.vendor) errors.push("Choose the vendor you recommend.");
  if (!String(form.recommendation || "").trim()) errors.push("Write the letter of recommendation.");
  if (errors.length) return { errors };
  return { body: { vendor: form.vendor, recommendation: form.recommendation.trim() } };
}

/** Bids not yet fully reviewed, by vendor code: the server refuses a recommendation until there are none. */
export function unreviewed(bids) {
  return (bids || []).filter((b) => b.technical.acceptable === null || !b.commercial.reviewed).map((b) => b.vendor.code);
}

export const money = (amount, currency) => `${Number(amount).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ${currency || ""}`.trim();

export function listQuery({ status = "", q = "" } = {}) {
  const p = new URLSearchParams();
  if (status) p.set("status", status);
  if (q.trim()) p.set("q", q.trim());
  const t = p.toString();
  return t ? `?${t}` : "";
}
