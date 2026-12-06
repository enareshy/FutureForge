// ANSI X12 (version 004010) for the four documents a purchasing exchange needs, and their JSON twins (docs/PROCUREMENT_REMAINING_ROUND.md).
//   out: 850 purchase order           in: 855 purchase order acknowledgement, 856 advance shipping notice, 810 invoice          back: 997 functional acknowledgement
// Only the segments and elements this exchange uses are read or written; anything else in a document is ignored, and a document that lacks what is needed is refused with
// the segment and reason. Money in X12 is a decimal in major units (TDS is whole minor units with two implied decimals, as the standard says).
import { invalidProcurement } from "../mes-core/errors.js";

const bad = (message) => invalidProcurement(message);
const pad = (text, n) => String(text ?? "").slice(0, n).padEnd(n, " ");
const ccyymmdd = (iso) => String(iso || "").replace(/-/g, "").slice(0, 8);
const fromDate = (x12) => (/^\d{8}$/.test(x12 || "") ? `${x12.slice(0, 4)}-${x12.slice(4, 6)}-${x12.slice(6, 8)}` : "");
const clean = (text) => String(text ?? "").replace(/[*~>\r\n]/g, " ").trim();
const num = (n) => String(Number(Number(n).toFixed(6)));

export const isX12 = (text) => /^\s*ISA/.test(String(text));

/** Splits an X12 interchange into segments: [{ id, e: [elements...] }]. The delimiters are read from the ISA segment itself. */
export function parseSegments(text) {
  const raw = String(text).replace(/^\s+/, "");
  if (!raw.startsWith("ISA") || raw.length < 106) throw bad("Not an X12 interchange: it must start with an ISA segment of 106 characters");
  const element = raw[3];
  const terminator = raw[105];
  if (!terminator || /[A-Za-z0-9 ]/.test(element) || /[A-Za-z0-9 ]/.test(terminator)) throw bad("The ISA segment has no usable delimiters");
  const out = raw.split(terminator).map((s) => s.replace(/^[\r\n]+/, "").trim()).filter(Boolean).map((s) => { const parts = s.split(element); return { id: parts[0], e: parts.slice(1) }; });
  if (!out.some((s) => s.id === "IEA")) throw bad("The interchange is not complete: there is no IEA segment");
  return out;
}

const first = (segs, id) => segs.find((s) => s.id === id);

/** Reads one transaction set into the same shape the JSON documents use. */
export function parseDocument(text) {
  const segs = parseSegments(text);
  const isa = first(segs, "ISA");
  const st = first(segs, "ST");
  if (!st) throw bad("There is no transaction set (ST segment)");
  const header = { sender: (isa.e[5] || "").trim(), receiver: (isa.e[7] || "").trim(), interchange: (isa.e[12] || "").trim(), group: first(segs, "GS")?.e[5] || "", control: st.e[1] || "", set: st.e[0] };
  const need = (value, what) => { if (!String(value ?? "").trim()) throw bad(what); return String(value).trim(); };
  if (st.e[0] === "855") {
    const bak = first(segs, "BAK");
    if (!bak) throw bad("855: the BAK segment is missing");
    const order = need(bak.e[2], "855: BAK03 (purchase order number) is missing");
    const confirmations = [];
    let line = null;
    for (const s of segs) {
      if (s.id === "PO1") line = Number(s.e[0]);
      if (s.id === "ACK" && line != null) {
        const date = fromDate(s.e[4]);
        if (s.e[0] && !["IA", "IC", "IB", "DR", "AC", "AT"].includes(s.e[0]) && !date) continue;
        if (date) confirmations.push({ line_no: line, confirmed_date: date });
      }
    }
    return { header, doc: { type: "ack", order, confirmations } };
  }
  if (st.e[0] === "856") {
    const bsn = first(segs, "BSN");
    if (!bsn) throw bad("856: the BSN segment is missing");
    const order = need(first(segs, "PRF")?.e[0], "856: PRF01 (purchase order number) is missing");
    const lines = [];
    let current = null;
    for (const s of segs) {
      if (s.id === "LIN") current = { line_no: Number(s.e[0]), quantity: 0, lot_number: "" };
      if (s.id === "SN1" && current) { current.quantity = Number(s.e[1]); lines.push(current); }
      if (s.id === "REF" && s.e[0] === "LT" && current) current.lot_number = clean(s.e[1]);
    }
    if (!lines.length) throw bad("856: there is no LIN/SN1 item line");
    for (const l of lines) if (!Number.isInteger(l.line_no)) throw bad("856: LIN01 must be the purchase order line number");
    return { header, doc: { type: "asn", order, asn_number: need(bsn.e[1], "856: BSN02 (shipment identification) is missing"), shipped_on: fromDate(bsn.e[2]) || undefined, lines } };
  }
  if (st.e[0] === "810") {
    const big = first(segs, "BIG");
    if (!big) throw bad("810: the BIG segment is missing");
    const invoiceNumber = need(big.e[1], "810: BIG02 (invoice number) is missing");
    const defaultOrder = (big.e[3] || "").trim();
    const currency = (first(segs, "CUR")?.e[1] || "").trim();
    const lines = [];
    for (let i = 0; i < segs.length; i += 1) {
      const s = segs[i];
      if (s.id !== "IT1") continue;
      const next = segs[i + 1];
      const order = next?.id === "REF" && next.e[0] === "PO" ? clean(next.e[1]) : defaultOrder;
      if (!order) throw bad(`810: IT1 line ${s.e[0] || i + 1} has no purchase order (BIG04 or a REF*PO segment)`);
      lines.push({ order, line: Number(s.e[0]), quantity: Number(s.e[1]), unit_price: s.e[3] === "" || s.e[3] == null ? undefined : Number(s.e[3]) });
    }
    if (!lines.length) throw bad("810: there is no IT1 line");
    const tds = first(segs, "TDS");
    return { header, doc: { type: "invoice", vendor_invoice_number: invoiceNumber, invoice_date: fromDate(big.e[0]) || undefined, ...(currency ? { currency } : {}), ...(tds ? { stated_total_minor: Number(tds.e[0]) } : {}), lines } };
  }
  throw bad(`Transaction set ${st.e[0]} is not supported here (supported: 855, 856 and 810 in; 850 out)`);
}

const envelope = (inner, { sender, receiver, control, set, functional }) => {
  const now = new Date();
  const d = now.toISOString().slice(0, 10).replace(/-/g, "");
  const t = now.toISOString().slice(11, 16).replace(":", "");
  const c = String(control).padStart(9, "0").slice(-9);
  const segs = [
    `ISA*00*${pad("", 10)}*00*${pad("", 10)}*ZZ*${pad(sender, 15)}*ZZ*${pad(receiver, 15)}*${d.slice(2)}*${t}*U*00401*${c}*0*P*>`,
    `GS*${functional}*${clean(sender)}*${clean(receiver)}*${d}*${t}*${Number(control)}*X*004010`,
    `ST*${set}*${String(control).padStart(4, "0").slice(-4)}`,
    ...inner,
  ];
  segs.push(`SE*${segs.length - 1}*${String(control).padStart(4, "0").slice(-4)}`, `GE*1*${Number(control)}`, `IEA*1*${c}`);
  return `${segs.join("~\n")}~\n`;
};

/** An 850 for a purchase order: `order` is { number, date, currency, vendor_name, customer_name, lines: [{ line_no, item, description, quantity, uom, unit_price, due_date }] } (prices in major units). */
export function build850(order, ids, control) {
  const inner = [`BEG*00*SA*${clean(order.number)}**${ccyymmdd(order.date)}`, `CUR*BY*${clean(order.currency)}`, `N1*BY*${clean(order.customer_name)}*92*${clean(ids.sender)}`, `N1*VN*${clean(order.vendor_name)}*92*${clean(ids.receiver)}`];
  for (const l of order.lines) {
    inner.push(`PO1*${l.line_no}*${num(l.quantity)}*${clean(l.uom || "EA")}*${num(l.unit_price)}**VP*${clean(l.item || "")}`);
    if (l.description) inner.push(`PID*F****${clean(l.description).slice(0, 80)}`);
    if (l.due_date) inner.push(`DTM*002*${ccyymmdd(l.due_date)}`);
  }
  inner.push(`CTT*${order.lines.length}`);
  return envelope(inner, { ...ids, control, set: "850", functional: "PO" });
}

/** A 997 answering the set that came in: accepted, or rejected with the reason as a note. */
export function build997(header, accepted, ids, control, reason = "") {
  const group = { 855: "PR", 856: "SH", 810: "IN" }[header.set] || "PO";
  const inner = [`AK1*${group}*${clean(header.group) || "0"}`, `AK2*${clean(header.set)}*${clean(header.control)}`, ...(accepted ? [] : [`AK3*ST*1**8`, `AK4*1**7*${clean(reason).slice(0, 25)}`]), `AK5*${accepted ? "A" : "R"}`, `AK9*${accepted ? "A" : "R"}*1*1*${accepted ? 1 : 0}`];
  return envelope(inner, { ...ids, control, set: "997", functional: "FA" });
}
