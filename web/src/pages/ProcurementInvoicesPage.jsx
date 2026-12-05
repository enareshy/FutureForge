import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../api.js";
import { money } from "../procurement/orderModel.js";

// Vendor invoices. Finance enters them against purchase orders; each is routed to finance and to the plant that received the goods. The three-way
// match puts differences on hold (a flag, not a wall). The plant confirms, comments or disputes. Finance hands the invoice to its own system, which
// reports it paid; the platform proposes payments but does not pay.
const TABS = [["invoices", "Invoices"], ["queue", "Match queue and holds"], ["plant", "For my plant"], ["proposals", "Payment proposals"], ["grni", "Received, not invoiced"]];
const EMPTY = { vendor: "", vendor_invoice_number: "", invoice_date: "", due_date: "", stated_total: "", e_invoice_ref: "", tds_section: "", tds: "", lines: [{ order: "", line: "1", quantity: "", price: "" }] };

export default function ProcurementInvoicesPage() {
  const [tab, setTab] = useState("invoices");
  const [items, setItems] = useState([]);
  const [detail, setDetail] = useState(null);
  const [plantView, setPlantView] = useState(false);
  const [form, setForm] = useState(null);
  const [reason, setReason] = useState("");
  const [paid, setPaid] = useState({ payment_reference: "", finance_reference: "" });
  const [proposals, setProposals] = useState([]);
  const [dueBy, setDueBy] = useState("");
  const [grni, setGrni] = useState({ lines: [], by_vendor: [] });
  const [csv, setCsv] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      if (tab === "invoices") setItems((await procurement.invoices("?view=open")).items || []);
      if (tab === "queue") {
        const [m, h] = await Promise.all([procurement.invoices("?view=mismatch"), procurement.invoices("?view=hold")]);
        const all = [...(m.items || []), ...(h.items || [])];
        setItems(all.filter((x, i) => all.findIndex((y) => y.id === x.id) === i));
      }
      if (tab === "plant") setItems((await procurement.siteInvoices()).items || []);
      if (tab === "proposals") setProposals((await procurement.paymentProposals()).items || []);
      if (tab === "grni") setGrni(await procurement.receivedNotInvoiced());
    } catch (err) {
      setError(err.message);
    }
  }, [tab]);
  useEffect(() => { load(); }, [load]);

  async function run(action, done = "") {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await action();
      if (done) setMessage(done);
      await load();
      return result;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const open = async (ref, plant) => {
    setForm(null);
    setReason("");
    setPlantView(plant);
    try {
      setDetail(plant ? await procurement.siteInvoice(ref) : await procurement.invoice(ref));
    } catch (err) {
      setError(err.message);
    }
  };
  const act = async (name, body = {}, done = "") => {
    const r = await run(() => procurement.invoiceAction(detail.number, name, body), done);
    if (r) { setDetail(r); setReason(""); }
    return r;
  };
  const siteAct = async (action, done) => {
    const r = await run(() => procurement.siteInvoiceAction(detail.number, { action, note: reason }), done);
    if (r) { setDetail(r); setReason(""); }
  };
  const field = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));
  const line = (i, name) => (e) => setForm((f) => ({ ...f, lines: f.lines.map((l, n) => (n === i ? { ...l, [name]: e.target.value } : l)) }));

  async function capture() {
    const body = {
      vendor: form.vendor, vendor_invoice_number: form.vendor_invoice_number, ...(form.invoice_date ? { invoice_date: form.invoice_date } : {}), ...(form.due_date ? { due_date: form.due_date } : {}),
      ...(form.stated_total ? { stated_total_minor: Math.round(Number(form.stated_total) * 100) } : {}), ...(form.e_invoice_ref ? { e_invoice_ref: form.e_invoice_ref } : {}),
      ...(form.tds_section ? { tds_section: form.tds_section } : {}), ...(form.tds ? { tds_minor: Math.round(Number(form.tds) * 100) } : {}),
      lines: form.lines.map((l) => ({ order: l.order, line: Number(l.line), quantity: Number(l.quantity), ...(l.price ? { unit_price_minor: Math.round(Number(l.price) * 100) } : {}) })),
    };
    const r = await run(() => procurement.captureInvoice(body), "");
    if (r) { setForm(null); setDetail(r); setPlantView(false); setMessage(`Invoice ${r.number} routed to finance and to the receiving plant. Match: ${r.match_status.toLowerCase().replace(/_/g, " ")}.${r.warnings.length ? ` Note: ${r.warnings.join("; ")}` : ""}`); }
  }

  return (
    <section>
      <h2>Invoices</h2>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <div className="tabs" role="tablist">
        {TABS.map(([key, label]) => <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "btn" : "btn ghost"} onClick={() => { setTab(key); setDetail(null); setItems([]); }}>{label}</button>)}
        <button className="btn" onClick={() => { setDetail(null); setForm({ ...EMPTY, lines: [{ ...EMPTY.lines[0] }] }); }}>Enter invoice</button>
      </div>

      {["invoices", "queue", "plant"].includes(tab) ? (
        <div className="panel">
          <table aria-label="Invoice list">
            <thead><tr><th>Invoice</th><th>Vendor</th><th>Vendor's number</th><th>Total</th><th>Status</th><th>Plant</th><th>Match</th><th>Hold</th></tr></thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id}>
                  <td><button className="link" onClick={() => open(i.number, tab === "plant")}>{i.number}</button></td><td>{i.vendor}</td><td>{i.vendor_invoice_number}</td><td>{i.total_minor == null ? "" : money(i.total_minor, i.currency)}</td>
                  <td>{i.status.toLowerCase().replace(/_/g, " ")}</td><td>{i.site_status.toLowerCase()}</td><td>{i.match_status.toLowerCase().replace(/_/g, " ")}</td><td>{i.hold ? i.hold_reason : ""}</td>
                </tr>
              ))}
              {!items.length ? <tr><td colSpan="8">Nothing here.</td></tr> : null}
            </tbody>
          </table>
        </div>
      ) : null}

      {tab === "proposals" ? (
        <div className="panel">
          <div className="grid"><label className="field"><span>Pay what is due by</span><input type="date" value={dueBy} onChange={(e) => setDueBy(e.target.value)} /></label></div>
          <button className="btn" disabled={busy} onClick={() => run(() => procurement.createPaymentProposal(dueBy ? { due_by: dueBy } : {}), "Proposal made")}>Make a payment proposal</button>
          {proposals.map((p) => (
            <div key={p.id} className="panel" aria-label={`Proposal ${p.number}`}>
              <h4>{p.number} ({p.status.toLowerCase()}, due by {p.due_by})</h4>
              <p>{p.totals.map((t) => money(t.amount_minor, t.currency)).join(", ")} in {p.lines.length} invoice{p.lines.length === 1 ? "" : "s"}. {p.excluded.length ? `${p.excluded.length} left out: ${p.excluded.map((e) => `${e.invoice} (${e.reasons.join(", ")})`).join("; ")}.` : ""}</p>
              <button className="btn ghost" disabled={busy} onClick={async () => { const r = await run(() => procurement.exportPaymentProposal(p.number), `${p.number} exported`); if (r) setCsv(r.csv); }}>Export {p.number}</button>
            </div>
          ))}
          {csv ? <pre aria-label="Export file">{csv}</pre> : null}
        </div>
      ) : null}

      {tab === "grni" ? (
        <div className="panel">
          <table aria-label="Received not invoiced">
            <thead><tr><th>Order</th><th>Vendor</th><th>Item</th><th>Received</th><th>Invoiced</th><th>Open</th><th>Value</th></tr></thead>
            <tbody>
              {grni.lines.map((l) => <tr key={`${l.order}-${l.line_no}`}><td>{l.order}</td><td>{l.vendor}</td><td>{l.item}</td><td>{l.received}</td><td>{l.invoiced}</td><td>{l.open}</td><td>{money(l.value_minor, l.currency)}</td></tr>)}
              {!grni.lines.length ? <tr><td colSpan="7">Everything received has been invoiced.</td></tr> : null}
            </tbody>
          </table>
          <p>{grni.by_vendor.map((t) => `${t.vendor}: ${money(t.value_minor, t.currency)}`).join(" · ")}</p>
        </div>
      ) : null}

      {form ? (
        <div className="panel">
          <h3>Enter a vendor invoice</h3>
          <div className="grid">
            <label className="field"><span>Vendor</span><input value={form.vendor} onChange={field("vendor")} /></label>
            <label className="field"><span>Vendor's invoice number</span><input value={form.vendor_invoice_number} onChange={field("vendor_invoice_number")} /></label>
            <label className="field"><span>Invoice date</span><input type="date" value={form.invoice_date} onChange={field("invoice_date")} /></label>
            <label className="field"><span>Due date</span><input type="date" value={form.due_date} onChange={field("due_date")} /></label>
            <label className="field"><span>Total printed on the invoice</span><input type="number" step="0.01" value={form.stated_total} onChange={field("stated_total")} /></label>
            <label className="field"><span>E-invoice reference (IRN)</span><input value={form.e_invoice_ref} onChange={field("e_invoice_ref")} /></label>
            <label className="field"><span>TDS section</span><input value={form.tds_section} onChange={field("tds_section")} /></label>
            <label className="field"><span>TDS deducted</span><input type="number" step="0.01" value={form.tds} onChange={field("tds")} /></label>
          </div>
          <table>
            <thead><tr><th>Order</th><th>Line</th><th>Quantity invoiced</th><th>Unit price (if different)</th><th></th></tr></thead>
            <tbody>
              {form.lines.map((l, i) => (
                <tr key={i}>
                  <td><input aria-label={`Invoice line ${i + 1} order`} value={l.order} onChange={line(i, "order")} /></td>
                  <td><input aria-label={`Invoice line ${i + 1} order line`} type="number" value={l.line} onChange={line(i, "line")} /></td>
                  <td><input aria-label={`Invoice line ${i + 1} quantity`} type="number" value={l.quantity} onChange={line(i, "quantity")} /></td>
                  <td><input aria-label={`Invoice line ${i + 1} price`} type="number" step="0.01" value={l.price} onChange={line(i, "price")} /></td>
                  <td><button className="btn ghost" onClick={() => setForm((f) => ({ ...f, lines: f.lines.filter((_, n) => n !== i) }))}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <button className="btn ghost" onClick={() => setForm((f) => ({ ...f, lines: [...f.lines, { ...EMPTY.lines[0] }] }))}>Add line</button>
          <button className="btn" disabled={busy || !form.vendor || !form.vendor_invoice_number} onClick={capture}>Route the invoice</button>
          <button className="btn ghost" onClick={() => setForm(null)}>Cancel</button>
        </div>
      ) : null}

      {detail && !form ? (
        <div className="panel" aria-label={`Invoice ${detail.number}`}>
          <h3>{detail.number}: {detail.vendor} {detail.vendor_invoice_number}</h3>
          <p>
            <strong>{detail.status.toLowerCase().replace(/_/g, " ")}</strong> · plant: {detail.site_status.toLowerCase()} · match: {detail.match_status.toLowerCase().replace(/_/g, " ")}
            {detail.total_minor == null ? "" : ` · ${money(detail.subtotal_minor, detail.currency)} + tax ${money(detail.tax_minor, detail.currency)} = ${money(detail.total_minor, detail.currency)}`}
            {detail.tds_minor ? ` · TDS ${detail.tds_section} ${money(detail.tds_minor, detail.currency)}` : ""}{detail.e_invoice_ref ? ` · IRN ${detail.e_invoice_ref}` : ""}{detail.due_date ? ` · due ${detail.due_date}` : ""}
          </p>
          {detail.hold ? <p className="warn" aria-label="Hold">On hold: {detail.hold_reason}</p> : null}
          {detail.warnings.length ? <ul aria-label="Warnings" className="warn">{detail.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : null}
          {detail.match.length ? <ul aria-label="Match differences" className="warn">{detail.match.map((m) => <li key={m.issue}>{m.issue}</li>)}</ul> : null}
          <table aria-label="Invoice lines">
            <thead><tr><th>#</th><th>Order</th><th>Quantity</th><th>Unit price</th><th>Tax</th><th>Total</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => <tr key={l.id}><td>{l.line_no}</td><td>{l.order} line {l.order_line_no}</td><td>{l.quantity}</td><td>{l.unit_price_minor == null ? "" : money(l.unit_price_minor, detail.currency)}</td><td>{l.tax_code || ""}</td><td>{l.line_total_minor == null ? "" : money(l.line_total_minor, detail.currency)}</td></tr>)}
            </tbody>
          </table>
          {detail.tax.length ? <p>{detail.tax.map((t) => `${t.code}: CGST ${money(t.cgst_minor, detail.currency)}, SGST ${money(t.sgst_minor, detail.currency)}, IGST ${money(t.igst_minor, detail.currency)}`).join("; ")}</p> : null}

          <label className="field"><span>Note or reason</span><input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          {plantView ? (
            <div>
              <button className="btn" disabled={busy} onClick={() => siteAct("CONFIRM", "Confirmed: received as invoiced")}>Confirm: received as invoiced</button>
              <button className="btn ghost" disabled={busy || !reason} onClick={() => siteAct("COMMENT", "Comment recorded")}>Add comment</button>
              <button className="btn ghost" disabled={busy || !reason} onClick={() => siteAct("DISPUTE", "Dispute recorded: the invoice is on hold")}>Dispute</button>
            </div>
          ) : (
            <div>
              {detail.status === "ROUTED" ? <button className="btn" disabled={busy} onClick={async () => { const r = await act("hand-off", {}, ""); if (r) setMessage(`Handed to finance.${r.hand_off_warnings?.length ? ` Note: ${r.hand_off_warnings.join("; ")}` : ""}`); }}>Hand off to finance</button> : null}
              {!["PAID", "CANCELLED"].includes(detail.status) ? <button className="btn ghost" disabled={busy} onClick={() => act("match", {}, "Matched again")}>Match again</button> : null}
              {detail.match_status === "MISMATCH" ? <button className="btn ghost" disabled={busy || !reason} onClick={() => act("match/waive", { reason }, "Differences waived")}>Waive the differences</button> : null}
              {detail.site_status === "DISPUTED" ? <button className="btn ghost" disabled={busy || !reason} onClick={() => act("resolve", { note: reason }, "Dispute resolved")}>Resolve the plant's dispute</button> : null}
              {!["PAID", "CANCELLED"].includes(detail.status) && !detail.hold ? <button className="btn ghost" disabled={busy || !reason} onClick={() => act("hold", { reason }, "Put on hold")}>Put on hold</button> : null}
              {detail.hold ? <button className="btn ghost" disabled={busy || !reason} onClick={async () => { const r = await act("release", { note: reason }, ""); if (r) setMessage(`Released.${r.release_warnings?.length ? ` Note: ${r.release_warnings.join("; ")}` : ""}`); }}>Release the hold</button> : null}
              {!["PAID", "CANCELLED"].includes(detail.status) ? <button className="btn ghost" disabled={busy || !reason} onClick={() => act("cancel", { reason }, "Invoice cancelled")}>Cancel invoice</button> : null}
              {detail.status === "HANDED_OFF" ? (
                <div className="grid">
                  <label className="field"><span>Payment reference</span><input value={paid.payment_reference} onChange={(e) => setPaid({ ...paid, payment_reference: e.target.value })} /></label>
                  <label className="field"><span>Finance system's reference</span><input value={paid.finance_reference} onChange={(e) => setPaid({ ...paid, finance_reference: e.target.value })} /></label>
                  <button className="btn" disabled={busy || !paid.payment_reference} onClick={() => act("paid", { payment_reference: paid.payment_reference, ...(paid.finance_reference ? { finance_reference: paid.finance_reference } : {}) }, "Reported paid")}>Record as paid</button>
                </div>
              ) : null}
            </div>
          )}
          <h4>History</h4>
          <ul aria-label="History">{detail.history.map((n) => <li key={n.id}>{n.at} {n.by || "system"}: {n.kind.toLowerCase().replace(/_/g, " ")}{n.note ? ` (${n.note})` : ""}</li>)}</ul>
        </div>
      ) : null}
    </section>
  );
}
