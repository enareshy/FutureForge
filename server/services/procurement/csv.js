// CSV for people who open it in a spreadsheet. A cell that is text and starts with = + - @ (or a tab or return) would be run as a formula by the spreadsheet, and
// vendors can now supply some of that text (names, invoice numbers), so such a cell is prefixed with an apostrophe. Numbers are written as numbers.
import { toMajor } from "./currency.js";

export function csvCell(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  let text = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export const toCsv = (header, rows) => [header.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n");
const major = (minor, currency) => (minor == null ? "" : toMajor(Math.round(Number(minor)), currency));

/** The table behind each analytics answer, as a header and rows (amounts in major units of the report currency). */
export function analyticsTable(kind, d) {
  if (kind === "spend") return { header: ["Group", "Orders", "Ordered", "Received", "Invoiced", "Share %"], rows: d.items.map((r) => [r.key, r.orders, major(r.ordered_minor, d.currency), major(r.received_minor, d.currency), major(r.invoiced_minor, d.currency), r.share_percent]) };
  if (kind === "commitments") return { header: ["Vendor", "Open value"], rows: d.by_vendor.map((r) => [r.key, major(r.value_minor, d.currency)]) };
  if (kind === "savings") return { header: ["Order", "Vendor", "Item", "Basis", "Difference"], rows: d.biggest.map((b) => [b.order, b.vendor, b.item, b.basis, major(b.difference_minor, d.currency)]) };
  if (kind === "cycle-times") return { header: ["Step", "Orders", "Average days", "Median days", "Slowest tenth days"], rows: Object.entries(d.steps).map(([k, s]) => [k.replace(/_/g, " "), s.n, s.average_days ?? "", s.median_days ?? "", s.p90_days ?? ""]) };
  return {
    header: ["Rank", "Vendor", "Name", "Orders", "Score", "Delivery", "Quality", "Price", "Invoices", "Acknowledgement"],
    rows: d.items.map((v) => [v.rank ?? "", v.vendor, v.name, v.orders, v.score ?? "", ...["delivery", "quality", "price", "invoices", "acknowledgement"].map((k) => v.metrics[k].score ?? "")]),
  };
}
