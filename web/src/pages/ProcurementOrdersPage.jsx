import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { procurement } from "../api.js";
import { EMPTY_ORDER_LINE, fromOrder, money, toLines, typedSubtotal } from "../procurement/orderModel.js";

// Purchase orders: raise one (by hand, from an approved requisition, from an award or a contract), send it for approval, send it to the vendor,
// record the vendor's confirmed dates, receive goods against its lines, amend it, and keep an eye on late and unacknowledged orders.
// Statuses and steps are the customer's own (see "Approval setup"); limits only warn.
const TABS = [["mine", "My orders"], ["all", "All"], ["open", "Open"], ["waiting", "Waiting for me"], ["late", "Late"], ["due_week", "Due this week"], ["unacknowledged", "Not acknowledged"], ["at_vendor", "At vendors"]];
const DECISION_VERBS = ["approve", "reject", "return"];
const RECEIVING_VERBS = ["receive_partial", "receive_all"];

// ?filter= opens one list directly (the home cards "Late deliveries" and "Open purchase orders" link to ?filter=late and ?filter=open)
const FILTERS = ["open", "late", "due_week", "unacknowledged", "at_vendor", "waiting", "all", "mine"];

export default function ProcurementOrdersPage() {
  const [params] = useSearchParams();
  const [tab, setTab] = useState(() => (FILTERS.includes(params.get("filter")) ? params.get("filter") : "mine"));
  const [items, setItems] = useState([]);
  const [vendors, setVendors] = useState([]);
  const [detail, setDetail] = useState(null);
  const [form, setForm] = useState(null);
  const [source, setSource] = useState({ requisition: "", vendor: "", agreement: "", releaseLines: "" });
  const [reason, setReason] = useState("");
  const [ack, setAck] = useState({ line_no: "1", confirmed_date: "", note: "" });
  const [receipt, setReceipt] = useState({ line: "1", quantity: "", lot_number: "", location: "", delivery_note: "", certificate: "" });
  const [asn, setAsn] = useState({ asn_number: "", line_no: "1", quantity: "", lot_number: "" });
  const [amend, setAmend] = useState({ line_no: "1", quantity: "", price: "", reason: "" });
  const [printing, setPrinting] = useState(null);
  const [atVendor, setAtVendor] = useState([]);
  const [fromOp, setFromOp] = useState({ work_order: "", operation: "", vendor: "", item: "", price: "", due_date: "" });
  const [sendOut, setSendOut] = useState({ line: "1", lot_number: "", quantity: "", location: "" });
  const [backIn, setBackIn] = useState({ line: "1", accepted: "", rejected: "", reject_reason: "", lot_number: "", location: "", complete: false, short_close_reason: "" });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    try {
      if (tab === "at_vendor") { setAtVendor((await procurement.outside("?view=at_vendor")).items || []); setItems([]); return; }
      if (tab === "waiting") setItems((await procurement.orderApprovals()).items || []);
      else setItems((await procurement.orders(tab === "mine" ? "?mine=1" : ["open", "late", "due_week", "unacknowledged"].includes(tab) ? `?view=${tab}` : "")).items || []);
    } catch (err) {
      setError(err.message);
    }
  }, [tab]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { procurement.vendors("").then((r) => setVendors(r.items || [])).catch(() => {}); }, []);

  const open = useCallback(async (ref) => {
    setForm(null);
    setPrinting(null);
    setReason("");
    setMessage("");
    try {
      setDetail(await procurement.order(ref));
    } catch (err) {
      setError(err.message);
    }
  }, []);

  async function run(action, done = "") {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await action();
      if (done) setMessage(done);
      await loadList();
      return result;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const showResult = (result) => { if (result) { setForm(null); setDetail(result); } };
  const field = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));
  const line = (i, name) => (e) => setForm((f) => ({ ...f, lines: f.lines.map((l, n) => (n === i ? { ...l, [name]: e.target.value } : l)) }));

  const save = async () => {
    const body = { vendor: form.vendor, incoterms: form.incoterms, ship_to: form.ship_to, notes: form.notes, lines: toLines(form.lines) };
    showResult(await run(() => (form.ref ? procurement.updateOrder(form.ref, body) : procurement.createOrder(body)), "Saved"));
  };

  const parseRelease = (text) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [item, quantity, due] = l.split(",").map((c) => c.trim());
    return { item, quantity: Number(quantity), ...(due ? { due_date: due } : {}) };
  });

  const stage = detail?.my_stage?.can_decide ? detail.my_stage : null;
  const revStage = detail?.my_revision_stage?.can_decide ? detail.my_revision_stage : null;
  const pendingRevision = detail?.revisions?.find((r) => r.state === "PENDING");
  const sent = Boolean(detail?.sent_at) || detail?.mode === "ERP";

  return (
    <section>
      <h2>Purchase orders</h2>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}

      <div className="tabs" role="tablist">
        {TABS.map(([key, label]) => <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "btn" : "btn ghost"} onClick={() => setTab(key)}>{label}</button>)}
        <button className="btn" onClick={() => { setDetail(null); setForm({ vendor: "", incoterms: "", ship_to: "", notes: "", lines: [{ ...EMPTY_ORDER_LINE }] }); }}>New order</button>
      </div>

      {tab === "at_vendor" ? (
        <div className="panel">
          <table aria-label="At vendors">
            <thead><tr><th>Order</th><th>Vendor</th><th>Work order</th><th>Operation</th><th>Part</th><th>Sent</th><th>Back</th><th>Spoiled</th><th>At vendor</th><th>Due</th></tr></thead>
            <tbody>
              {atVendor.map((i) => <tr key={`${i.order}-${i.line_no}`}><td><button className="link" onClick={() => { setTab("all"); open(i.order); }}>{i.order}</button></td><td>{i.vendor}</td><td>{i.work_order}</td><td>{i.operation} {i.operation_name}</td><td>{i.item}</td><td>{i.sent}</td><td>{i.returned_good}</td><td>{i.returned_rejected}</td><td>{i.at_vendor}</td><td>{i.next_due || ""}{i.late ? " (late)" : ""}</td></tr>)}
              {!atVendor.length ? <tr><td colSpan="10">Nothing is out at a vendor.</td></tr> : null}
            </tbody>
          </table>
        </div>
      ) : (
      <div className="panel">
        <table>
          <thead><tr><th>Number</th><th>Vendor</th><th>Status</th><th>Total</th><th>Next delivery</th><th>{tab === "waiting" ? "Waiting stage" : "Notes"}</th></tr></thead>
          <tbody>
            {items.map((o) => (
              <tr key={`${o.id}-${o.revision_no || 0}`}>
                <td><button className="link" onClick={() => open(o.number)}>{o.number}</button></td>
                <td>{o.vendor_code} {o.vendor_name}</td><td>{o.status_label || o.status}</td><td>{money(o.total_minor, o.currency)}</td><td>{o.next_due || ""}</td>
                <td>{tab === "waiting" ? `${o.stage?.label || ""}${o.revision_no ? ` (amendment ${o.revision_no})` : ""}${o.on_behalf_of ? " (as deputy)" : ""}` : o.warnings?.length ? `${o.warnings.length} warning${o.warnings.length === 1 ? "" : "s"}` : o.mode === "ERP" ? "ERP" : ""}</td>
              </tr>
            ))}
            {!items.length ? <tr><td colSpan="6">Nothing here.</td></tr> : null}
          </tbody>
        </table>
      </div>
      )}

      <div className="panel">
        <h3>From a source</h3>
        <div className="grid">
          <label className="field"><span>Approved requisition</span><input value={source.requisition} onChange={(e) => setSource({ ...source, requisition: e.target.value })} /></label>
          <label className="field">
            <span>Vendor for the requisition</span>
            <select value={source.vendor} onChange={(e) => setSource({ ...source, vendor: e.target.value })}>
              <option value="">The one it names</option>
              {vendors.map((v) => <option key={v.code} value={v.code}>{v.code} {v.name}</option>)}
            </select>
          </label>
        </div>
        <button className="btn ghost" disabled={busy || !source.requisition} onClick={async () => { const r = await run(() => procurement.orderFromRequisition({ requisition: source.requisition, ...(source.vendor ? { vendor: source.vendor } : {}) }), "Order made from the requisition"); if (r) { setSource({ ...source, requisition: "" }); showResult(r); } }}>Order from requisition</button>
        <div className="grid">
          <label className="field"><span>Award agreement or contract</span><input value={source.agreement} onChange={(e) => setSource({ ...source, agreement: e.target.value })} /></label>
          <label className="field"><span>Release lines (item, quantity, due date), for a contract</span><textarea rows="3" value={source.releaseLines} onChange={(e) => setSource({ ...source, releaseLines: e.target.value })} /></label>
        </div>
        <button className="btn ghost" disabled={busy || !source.agreement} onClick={async () => { const r = await run(() => procurement.orderFromAgreement({ agreement: source.agreement, ...(source.releaseLines.trim() ? { lines: parseRelease(source.releaseLines) } : {}) }), "Order made from the agreement"); if (r) { setSource({ ...source, agreement: "", releaseLines: "" }); showResult(r); } }}>Order from agreement</button>
        <h4>For a vendor to do an operation</h4>
        <div className="grid">
          <label className="field"><span>Work order</span><input value={fromOp.work_order} onChange={(e) => setFromOp({ ...fromOp, work_order: e.target.value })} /></label>
          <label className="field"><span>Operation (code or number)</span><input value={fromOp.operation} onChange={(e) => setFromOp({ ...fromOp, operation: e.target.value })} /></label>
          <label className="field">
            <span>Processing vendor</span>
            <select value={fromOp.vendor} onChange={(e) => setFromOp({ ...fromOp, vendor: e.target.value })}>
              <option value="">Choose</option>
              {vendors.map((v) => <option key={v.code} value={v.code}>{v.code} {v.name}</option>)}
            </select>
          </label>
          <label className="field"><span>Part that is processed (if the work order names none)</span><input value={fromOp.item} onChange={(e) => setFromOp({ ...fromOp, item: e.target.value })} /></label>
          <label className="field"><span>Processing price per part</span><input type="number" step="0.01" value={fromOp.price} onChange={(e) => setFromOp({ ...fromOp, price: e.target.value })} /></label>
          <label className="field"><span>Back by</span><input type="date" value={fromOp.due_date} onChange={(e) => setFromOp({ ...fromOp, due_date: e.target.value })} /></label>
        </div>
        <button className="btn ghost" disabled={busy || !fromOp.work_order || !fromOp.operation || !fromOp.vendor} onClick={async () => { const r = await run(() => procurement.orderFromOperation({ work_order: fromOp.work_order, operation: fromOp.operation, vendor: fromOp.vendor, ...(fromOp.item ? { item: fromOp.item } : {}), ...(fromOp.price ? { unit_price: Number(fromOp.price) } : {}), ...(fromOp.due_date ? { due_date: fromOp.due_date } : {}) }), "Order made for the operation"); if (r) { setFromOp({ work_order: "", operation: "", vendor: "", item: "", price: "", due_date: "" }); showResult(r); } }}>Order the operation</button>
      </div>

      {form ? (
        <div className="panel">
          <h3>{form.ref ? `Edit ${form.ref}` : "New purchase order"}</h3>
          <div className="grid">
            <label className="field">
              <span>Vendor</span>
              <select value={form.vendor} onChange={field("vendor")} disabled={Boolean(form.ref)}>
                <option value="">Choose</option>
                {vendors.map((v) => <option key={v.code} value={v.code}>{v.code} {v.name}</option>)}
              </select>
            </label>
            <label className="field"><span>Incoterms</span><input value={form.incoterms} onChange={field("incoterms")} /></label>
            <label className="field"><span>Ship to</span><input value={form.ship_to} onChange={field("ship_to")} /></label>
            <label className="field"><span>Notes to the vendor</span><input value={form.notes} onChange={field("notes")} /></label>
          </div>
          <table>
            <thead><tr><th>Kind</th><th>Item or description</th><th>Quantity</th><th>Unit</th><th>Unit price</th><th>Tax code</th><th>Delivery date</th><th>Outside: work order</th><th>Operation</th><th></th></tr></thead>
            <tbody>
              {form.lines.map((l, i) => (
                <tr key={i}>
                  <td><select aria-label={`Line ${i + 1} kind`} value={l.kind} onChange={line(i, "kind")}><option value="ITEM">Item</option><option value="SERVICE">Service</option></select></td>
                  <td>{l.kind === "ITEM" ? <input aria-label={`Line ${i + 1} item`} value={l.item} onChange={line(i, "item")} /> : <input aria-label={`Line ${i + 1} description`} value={l.description} onChange={line(i, "description")} />}</td>
                  <td><input aria-label={`Line ${i + 1} quantity`} type="number" value={l.quantity} onChange={line(i, "quantity")} /></td>
                  <td><input aria-label={`Line ${i + 1} unit`} value={l.uom} onChange={line(i, "uom")} /></td>
                  <td><input aria-label={`Line ${i + 1} price`} type="number" step="0.01" value={l.price} onChange={line(i, "price")} /></td>
                  <td><input aria-label={`Line ${i + 1} tax code`} value={l.tax_code} onChange={line(i, "tax_code")} /></td>
                  <td><input aria-label={`Line ${i + 1} delivery date`} type="date" value={l.due_date} onChange={line(i, "due_date")} /></td>
                  <td><input aria-label={`Line ${i + 1} work order`} value={l.wo} onChange={line(i, "wo")} /></td>
                  <td><input aria-label={`Line ${i + 1} operation`} value={l.op} onChange={line(i, "op")} /></td>
                  <td><button className="btn ghost" onClick={() => setForm((f) => ({ ...f, lines: f.lines.filter((_, n) => n !== i) }))}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="subtle">Lines before tax: {money(typedSubtotal(form.lines), "")}</p>
          <button className="btn ghost" onClick={() => setForm((f) => ({ ...f, lines: [...f.lines, { ...EMPTY_ORDER_LINE }] }))}>Add line</button>
          <button className="btn" disabled={busy || !form.vendor} onClick={save}>Save order</button>
          <button className="btn ghost" onClick={() => setForm(null)}>Cancel</button>
        </div>
      ) : null}

      {detail && !form && !printing ? (
        <div className="panel" aria-label={`Order ${detail.number}`}>
          <h3>{detail.number}{detail.revision ? ` (revision ${detail.revision})` : ""}: {detail.vendor_code} {detail.vendor_name}</h3>
          <p>
            <strong>{detail.status_label || detail.status}</strong> · {money(detail.subtotal_minor, detail.currency)} + tax {money(detail.tax_minor, detail.currency)} = <strong>{money(detail.total_minor, detail.currency)}</strong>
            {detail.source_kind !== "MANUAL" ? ` · from ${detail.source_kind.toLowerCase()} ${detail.source_ref}` : ""}{detail.erp_reference ? ` · ERP ${detail.erp_reference}` : ""}
          </p>
          {detail.warnings?.length ? <ul aria-label="Warnings" className="warn">{detail.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : null}

          <table aria-label="Order lines">
            <thead><tr><th>#</th><th>Item or service</th><th>Quantity</th><th>Received</th><th>Unit price</th><th>Tax</th><th>Total</th><th>Deliveries</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.line_no}</td><td>{l.item_number || l.description}{l.outside ? ` (outside: ${l.outside.work_order} ${l.outside.operation}, sent ${l.outside.sent}, at vendor ${l.outside.at_vendor})` : ""}</td><td>{l.quantity} {l.uom}</td><td>{l.received_quantity}</td><td>{money(l.unit_price_minor, detail.currency)}</td><td>{money(l.tax_minor, detail.currency)}</td><td>{money(l.line_total_minor, detail.currency)}</td>
                  <td>{l.schedules.map((s) => `${s.quantity} on ${s.due_date}${s.confirmed_date ? ` (confirmed ${s.confirmed_date})` : ""}`).join("; ")}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {detail.stages.length ? <ol aria-label="Approval stages">{detail.stages.map((s) => <li key={s.id}>{s.revision_no ? `Amendment ${s.revision_no}` : `Round ${s.round}`}, {s.label} ({s.role}): <strong>{s.state}</strong>{s.reason ? ` (${s.reason})` : ""}</li>)}</ol> : null}

          {stage ? (
            <div className="panel">
              <h4>Your decision: {stage.label}</h4>
              <label className="field"><span>Reason (needed to reject or return)</span><input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
              {["approve", "return", "reject"].map((d) => <button key={d} className={d === "approve" ? "btn" : "btn ghost"} disabled={busy} onClick={async () => { const r = await run(() => procurement.decideOrder(detail.number, { decision: d, reason }), `Order ${d === "approve" ? "approved at this stage" : d === "reject" ? "rejected" : "returned"}`); if (r) { setDetail(r); setReason(""); } }}>{d === "approve" ? "Approve" : d === "return" ? "Return for changes" : "Reject"}</button>)}
            </div>
          ) : null}

          {pendingRevision ? (
            <div className="panel" aria-label="Pending amendment">
              <h4>Amendment {pendingRevision.revision_no} waits for approval ({pendingRevision.change_percent}% change)</h4>
              <p>{pendingRevision.reason}</p>
              {revStage ? (
                <div>
                  <label className="field"><span>Reason for the amendment decision</span><input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
                  <button className="btn" disabled={busy} onClick={async () => { const r = await run(() => procurement.decideRevision(detail.number, pendingRevision.revision_no, { decision: "approve", reason }), "Amendment approved at this stage"); if (r) setDetail(r); }}>Approve amendment</button>
                  <button className="btn ghost" disabled={busy} onClick={async () => { const r = await run(() => procurement.decideRevision(detail.number, pendingRevision.revision_no, { decision: "reject", reason }), "Amendment rejected"); if (r) setDetail(r); }}>Reject amendment</button>
                </div>
              ) : null}
            </div>
          ) : null}

          <div>
            {(detail.steps || []).filter((s) => !DECISION_VERBS.includes(s.verb) && !RECEIVING_VERBS.includes(s.verb)).map((s) => (
              <button key={s.code} className="btn" disabled={busy} onClick={async () => { const r = await run(() => procurement.orderStep(detail.number, s.code, { reason }), "Done"); if (r) { setDetail(r); setReason(""); } }}>{s.label}</button>
            ))}
            {detail.editable ? <button className="btn ghost" onClick={() => setForm({ ref: detail.number, vendor: detail.vendor_code, incoterms: detail.incoterms, ship_to: detail.ship_to, notes: detail.notes, lines: fromOrder(detail) })}>Edit</button> : null}
            <button className="btn ghost" onClick={async () => { try { setPrinting(await procurement.orderPrint(detail.number)); } catch (err) { setError(err.message); } }}>Print order</button>
          </div>
          {(detail.steps || []).some((s) => s.requires_reason) ? <label className="field"><span>Reason for the step (when it asks for one)</span><input value={reason} onChange={(e) => setReason(e.target.value)} /></label> : null}

          {sent ? (
            <div className="panel">
              <h4>The vendor</h4>
              <div className="grid">
                <label className="field"><span>Confirmed line</span><input type="number" value={ack.line_no} onChange={(e) => setAck({ ...ack, line_no: e.target.value })} /></label>
                <label className="field"><span>Confirmed date</span><input type="date" value={ack.confirmed_date} onChange={(e) => setAck({ ...ack, confirmed_date: e.target.value })} /></label>
              </div>
              <button className="btn ghost" disabled={busy || !ack.confirmed_date} onClick={async () => { const r = await run(() => procurement.acknowledgeOrder(detail.number, { confirmations: [{ line_no: Number(ack.line_no), confirmed_date: ack.confirmed_date }], note: ack.note }), "Vendor's dates recorded"); if (r) setDetail(r); }}>Record acknowledgement</button>
              <button className="btn ghost" disabled={busy} onClick={async () => { const r = await run(() => procurement.remindVendor(detail.number), "Reminder recorded"); if (r) setDetail(r); }}>Remind vendor</button>

              <h4>Receive goods</h4>
              <div className="grid">
                <label className="field"><span>Receive line</span><input type="number" value={receipt.line} onChange={(e) => setReceipt({ ...receipt, line: e.target.value })} /></label>
                <label className="field"><span>Quantity received</span><input type="number" value={receipt.quantity} onChange={(e) => setReceipt({ ...receipt, quantity: e.target.value })} /></label>
                <label className="field"><span>Lot number</span><input value={receipt.lot_number} onChange={(e) => setReceipt({ ...receipt, lot_number: e.target.value })} /></label>
                <label className="field"><span>Stock location</span><input value={receipt.location} onChange={(e) => setReceipt({ ...receipt, location: e.target.value })} /></label>
                <label className="field"><span>Delivery note number</span><input value={receipt.delivery_note} onChange={(e) => setReceipt({ ...receipt, delivery_note: e.target.value })} /></label>
                <label className="field"><span>Certificate of conformance (file reference)</span><input value={receipt.certificate} onChange={(e) => setReceipt({ ...receipt, certificate: e.target.value })} /></label>
              </div>
              <button className="btn ghost" disabled={busy || !receipt.quantity || !receipt.lot_number} onClick={async () => { const r = await run(() => procurement.receiveOrder(detail.number, { line: Number(receipt.line), quantity: Number(receipt.quantity), lot_number: receipt.lot_number, ...(receipt.location ? { location: receipt.location } : {}), ...(receipt.delivery_note ? { delivery_note: receipt.delivery_note } : {}), ...(receipt.certificate ? { certificate: receipt.certificate } : {}) }), "Goods received"); if (r) { setDetail(r); setReceipt({ ...receipt, quantity: "", lot_number: "", delivery_note: "", certificate: "" }); if (r.receipt_warnings?.length) setMessage(`Received.${r.inspection_id ? ` Held for inspection ${r.inspection_id}.` : ""} Note: ${r.receipt_warnings.join("; ")}`); } }}>Receive</button>
              <h4>Advance shipping notice from the vendor</h4>
              <div className="grid">
                <label className="field"><span>Notice number</span><input value={asn.asn_number} onChange={(e) => setAsn({ ...asn, asn_number: e.target.value })} /></label>
                <label className="field"><span>Notice: line</span><input type="number" value={asn.line_no} onChange={(e) => setAsn({ ...asn, line_no: e.target.value })} /></label>
                <label className="field"><span>Notice: quantity</span><input type="number" value={asn.quantity} onChange={(e) => setAsn({ ...asn, quantity: e.target.value })} /></label>
                <label className="field"><span>Notice: lot</span><input value={asn.lot_number} onChange={(e) => setAsn({ ...asn, lot_number: e.target.value })} /></label>
              </div>
              <button className="btn ghost" disabled={busy || !asn.quantity} onClick={async () => { const r = await run(() => procurement.addAsn(detail.number, { asn_number: asn.asn_number, lines: [{ line_no: Number(asn.line_no), quantity: Number(asn.quantity), ...(asn.lot_number ? { lot_number: asn.lot_number } : {}) }] }), "Advance shipping notice recorded"); if (r) setAsn({ asn_number: "", line_no: "1", quantity: "", lot_number: "" }); }}>Record advance notice</button>
            </div>
          ) : null}

          {detail.lines.some((l) => l.outside) ? (
            <div className="panel" aria-label="Outside processing">
              <h4>Outside processing</h4>
              <div className="grid">
                <label className="field"><span>Send: line</span><input type="number" value={sendOut.line} onChange={(e) => setSendOut({ ...sendOut, line: e.target.value })} /></label>
                <label className="field"><span>Send: lot</span><input value={sendOut.lot_number} onChange={(e) => setSendOut({ ...sendOut, lot_number: e.target.value })} /></label>
                <label className="field"><span>Send: quantity</span><input type="number" value={sendOut.quantity} onChange={(e) => setSendOut({ ...sendOut, quantity: e.target.value })} /></label>
                <label className="field"><span>Send: from location</span><input value={sendOut.location} onChange={(e) => setSendOut({ ...sendOut, location: e.target.value })} /></label>
              </div>
              <button className="btn ghost" disabled={busy || !sendOut.quantity || !sendOut.location} onClick={async () => { const r = await run(() => procurement.sendOutside(detail.number, { line: Number(sendOut.line), quantity: Number(sendOut.quantity), location: sendOut.location, ...(sendOut.lot_number ? { lot_number: sendOut.lot_number } : {}) }), "Material sent to the vendor"); if (r) { setDetail(r); setSendOut({ ...sendOut, quantity: "" }); if (r.outside_warnings?.length) setMessage(`Sent. Note: ${r.outside_warnings.join("; ")}`); } }}>Send material to the vendor</button>
              <div className="grid">
                <label className="field"><span>Back: line</span><input type="number" value={backIn.line} onChange={(e) => setBackIn({ ...backIn, line: e.target.value })} /></label>
                <label className="field"><span>Back: good parts</span><input type="number" value={backIn.accepted} onChange={(e) => setBackIn({ ...backIn, accepted: e.target.value })} /></label>
                <label className="field"><span>Back: spoiled parts</span><input type="number" value={backIn.rejected} onChange={(e) => setBackIn({ ...backIn, rejected: e.target.value })} /></label>
                <label className="field"><span>Why they were spoiled</span><input value={backIn.reject_reason} onChange={(e) => setBackIn({ ...backIn, reject_reason: e.target.value })} /></label>
                <label className="field"><span>Back: lot of the processed parts</span><input value={backIn.lot_number} onChange={(e) => setBackIn({ ...backIn, lot_number: e.target.value })} /></label>
                <label className="field"><span>Back: to location</span><input value={backIn.location} onChange={(e) => setBackIn({ ...backIn, location: e.target.value })} /></label>
                <label className="field"><span>Close the operation short</span><input type="checkbox" checked={backIn.complete} onChange={(e) => setBackIn({ ...backIn, complete: e.target.checked })} /></label>
                <label className="field"><span>Why it is closed short</span><input value={backIn.short_close_reason} onChange={(e) => setBackIn({ ...backIn, short_close_reason: e.target.value })} /></label>
              </div>
              <button className="btn" disabled={busy || (!backIn.accepted && !backIn.rejected)} onClick={async () => {
                const r = await run(() => procurement.returnOutside(detail.number, { line: Number(backIn.line), accepted: Number(backIn.accepted || 0), rejected: Number(backIn.rejected || 0), ...(backIn.reject_reason ? { reject_reason: backIn.reject_reason } : {}), ...(backIn.lot_number ? { lot_number: backIn.lot_number } : {}), ...(backIn.location ? { location: backIn.location } : {}), ...(backIn.complete ? { complete: true, short_close_reason: backIn.short_close_reason } : {}) }), "Parts received back");
                if (r) { setDetail(r); setBackIn({ ...backIn, accepted: "", rejected: "", reject_reason: "", lot_number: "" }); setMessage(`Received back. ${r.operation.completed ? `Operation ${r.operation.code} of ${r.operation.work_order} is complete. ` : ""}${r.non_conformance_suggested ? "Parts were spoiled: raise a non-conformance. " : ""}${r.outside_warnings?.length ? `Note: ${r.outside_warnings.join("; ")}` : ""}`); }
              }}>Receive parts back</button>
            </div>
          ) : null}

          {detail.approved_at && detail.mode !== "ERP" && !pendingRevision && !["closed-negative", "done"].includes(detail.status_kind) ? (
            <div className="panel">
              <h4>Amend this order</h4>
              <div className="grid">
                <label className="field"><span>Amend line</span><input type="number" value={amend.line_no} onChange={(e) => setAmend({ ...amend, line_no: e.target.value })} /></label>
                <label className="field"><span>New quantity</span><input type="number" value={amend.quantity} onChange={(e) => setAmend({ ...amend, quantity: e.target.value })} /></label>
                <label className="field"><span>New unit price</span><input type="number" step="0.01" value={amend.price} onChange={(e) => setAmend({ ...amend, price: e.target.value })} /></label>
                <label className="field"><span>Reason for the amendment</span><input value={amend.reason} onChange={(e) => setAmend({ ...amend, reason: e.target.value })} /></label>
              </div>
              <button className="btn ghost" disabled={busy || !amend.reason || (!amend.quantity && !amend.price)} onClick={async () => {
                const r = await run(() => procurement.amendOrder(detail.number, { reason: amend.reason, lines: [{ line_no: Number(amend.line_no), ...(amend.quantity ? { quantity: Number(amend.quantity) } : {}), ...(amend.price ? { unit_price: Number(amend.price) } : {}) }] }), "");
                if (r) { setDetail(r); setAmend({ line_no: "1", quantity: "", price: "", reason: "" }); setMessage(r.amendment.state === "PENDING" ? `Amendment ${r.amendment.revision_no} (${r.amendment.change_percent}%) waits for approval` : `Amendment ${r.amendment.revision_no} applied`); }
              }}>Amend</button>
            </div>
          ) : null}

          {detail.revisions.length ? <ul aria-label="Revisions">{detail.revisions.map((r) => <li key={r.revision_no}>Revision {r.revision_no}: {r.state.toLowerCase()}, {r.change_percent}% ({money(r.total_before_minor, detail.currency)} → {r.total_after_minor ? money(r.total_after_minor, detail.currency) : "pending"}): {r.reason}</li>)}</ul> : null}
          <h4>History</h4>
          <ul aria-label="History">{detail.history.map((h) => <li key={h.id}>{h.at} {h.actor || "system"}: {h.action.toLowerCase().replace(/_/g, " ")}{h.details?.reason ? ` (${h.details.reason})` : ""}</li>)}</ul>
        </div>
      ) : null}

      {printing ? (
        <div className="panel print-order" aria-label={`Print ${printing.number}`}>
          <h3>Purchase order {printing.number}{printing.revision ? ` revision ${printing.revision}` : ""}</h3>
          <p>Date {printing.date} · {printing.currency}{printing.incoterms ? ` · ${printing.incoterms}` : ""}</p>
          <p><strong>Vendor</strong> {printing.vendor.legal_name || printing.vendor.name} {printing.vendor.tax_id ? `GSTIN ${printing.vendor.tax_id}` : ""} {printing.vendor.address || ""}</p>
          <p><strong>Ship to</strong> {printing.ship_to || printing.ship_to_site?.name || ""}{printing.payment_terms ? ` · Payment ${printing.payment_terms.name}` : ""}</p>
          <table>
            <thead><tr><th>#</th><th>Item</th><th>Quantity</th><th>Price</th><th>Tax</th><th>Total</th><th>Deliveries</th></tr></thead>
            <tbody>{printing.lines.map((l) => <tr key={l.line_no}><td>{l.line_no}</td><td>{l.item || l.description}</td><td>{l.quantity} {l.uom}</td><td>{money(l.unit_price_minor, printing.currency)}</td><td>{l.tax_code || ""}</td><td>{money(l.line_total_minor, printing.currency)}</td><td>{l.deliveries.map((d) => `${d.quantity} by ${d.due_date}`).join(", ")}</td></tr>)}</tbody>
          </table>
          <p>Subtotal {money(printing.subtotal_minor, printing.currency)}; CGST {money(printing.tax_split.cgst, printing.currency)}, SGST {money(printing.tax_split.sgst, printing.currency)}, IGST {money(printing.tax_split.igst, printing.currency)}; <strong>Total {money(printing.total_minor, printing.currency)}</strong></p>
          {printing.notes ? <p>{printing.notes}</p> : null}
          <button className="btn" onClick={() => window.print()}>Print or save as PDF</button>
          <button className="btn ghost" onClick={() => setPrinting(null)}>Back to the order</button>
        </div>
      ) : null}
    </section>
  );
}
