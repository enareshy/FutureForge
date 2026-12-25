// Words, colours and shapes for the invoice screens. The server decides matching, holds and who may act; nothing here decides for it.

export const VIEWS = [
  { key: "open", label: "Open" },
  { key: "attention", label: "Needs attention" },
  { key: "plant", label: "For my plant" },
  { key: "all", label: "All" },
  { key: "payments", label: "Payment proposals" },
  { key: "grni", label: "Received, not invoiced" },
];
export const LIST_VIEWS = ["open", "attention", "plant", "all"];

export const STATUS = { ROUTED: ["With finance", "info"], HANDED_OFF: ["Handed off", "attention"], PAID: ["Paid", "good"], CANCELLED: ["Cancelled", "neutral"] };
export const MATCH = { NOT_MATCHED: ["Not matched", "neutral"], MATCHED: ["Matched", "good"], MISMATCH: ["Differences", "alert"], WAIVED: ["Differences waived", "attention"] };
export const SITE = { PENDING: ["Plant to confirm", "neutral"], CONFIRMED: ["Plant confirmed", "good"], COMMENTED: ["Plant commented", "info"], DISPUTED: ["Plant disputes", "alert"] };
export const word = (map, key) => map[key]?.[0] || String(key || "").toLowerCase().replace(/_/g, " ");
export const tone = (map, key) => map[key]?.[1] || "neutral";
export const words = (s) => String(s || "").toLowerCase().replace(/_/g, " ");

export const EMPTY_LINE = { order: "", line: "1", quantity: "", price: "" };
export const EMPTY_FORM = { vendor: "", vendor_invoice_number: "", invoice_date: "", due_date: "", stated_total: "", e_invoice_ref: "", tds_section: "", tds: "", lines: [{ ...EMPTY_LINE }] };

/** What is plainly missing before routing; the server checks the rest (orders, receipts, prices). */
export function formProblems(form) {
  const problems = [];
  if (!form.vendor) problems.push("Choose the vendor.");
  if (!form.vendor_invoice_number.trim()) problems.push("Enter the vendor's invoice number.");
  const lines = form.lines.filter((l) => l.order.trim());
  if (!lines.length) problems.push("Add at least one line: the purchase order it bills.");
  form.lines.forEach((l, i) => {
    if (l.order.trim() && !(Number(l.quantity) > 0)) problems.push(`Line ${i + 1} needs the quantity invoiced.`);
  });
  return problems;
}

export const toBody = (form) => ({
  vendor: form.vendor,
  vendor_invoice_number: form.vendor_invoice_number.trim(),
  ...(form.invoice_date ? { invoice_date: form.invoice_date } : {}),
  ...(form.due_date ? { due_date: form.due_date } : {}),
  ...(form.stated_total ? { stated_total: Number(form.stated_total) } : {}),
  ...(form.e_invoice_ref ? { e_invoice_ref: form.e_invoice_ref } : {}),
  ...(form.tds_section ? { tds_section: form.tds_section } : {}),
  ...(form.tds ? { tds: Number(form.tds) } : {}),
  lines: form.lines.filter((l) => l.order.trim()).map((l) => ({ order: l.order.trim(), line: Number(l.line), quantity: Number(l.quantity), ...(l.price ? { unit_price: Number(l.price) } : {}) })),
});
