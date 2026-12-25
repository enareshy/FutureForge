import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { procurement } from "../api.js";
import { SavedViews } from "../ui/index.ts";

// Receiving and inspection: lots held in quarantine until someone decides them, receipts kept outside the customer's tolerance, returns to the
// vendor, and the inspection plans and limits. Limits only warn: a delivery at the door is always taken in and recorded.
const TABS = [["inspect", "To inspect"], ["review", "Needs review"], ["returns", "Returns"], ["setup", "Plans and limits"]];
const EMPTY_PLAN = { item: "", vendor: "", name: "", sample_percent: "100", certificate_required: false, characteristics: "" };
const EMPTY_RETURN = { order: "", line: "1", lot_number: "", quantity: "", location: "", reason: "", expectation: "CREDIT", inspection_id: "" };

export default function ProcurementReceivingPage() {
  // ?tab= opens one section directly (the Dock's "Show the details" links here)
  const [params] = useSearchParams();
  const [tab, setTab] = useState(() => (TABS.some(([k]) => k === params.get("tab")) ? params.get("tab") : "inspect"));
  const [inspections, setInspections] = useState([]);
  const [selected, setSelected] = useState(null);
  const [decision, setDecision] = useState({ decision: "ACCEPT", reason: "", severity: "MEDIUM", results: {} });
  const [review, setReview] = useState({ over: [], under: [] });
  const [reviewNote, setReviewNote] = useState({});
  const [returns, setReturns] = useState([]);
  const [ret, setRet] = useState(EMPTY_RETURN);
  const [closing, setClosing] = useState({ outcome_note: "", credit_reference: "" });
  const [plans, setPlans] = useState([]);
  const [plan, setPlan] = useState(EMPTY_PLAN);
  const [tol, setTol] = useState({ defaults: { over_percent: 10, under_percent: 0 }, items: [] });
  const [defaults, setDefaults] = useState({ over: "", under: "" });
  const [newTol, setNewTol] = useState({ item: "", vendor: "", over_percent: "", under_percent: "" });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      if (tab === "inspect") setInspections((await procurement.inspections("?status=PENDING")).items || []);
      if (tab === "review") setReview(await procurement.receivingReview());
      if (tab === "returns") setReturns((await procurement.returns()).items || []);
      if (tab === "setup") { setPlans((await procurement.inspectionPlans()).items || []); setTol(await procurement.tolerances()); }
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

  const decide = async () => {
    const results = selected.characteristics.map((c) => ({ name: c.name, value: decision.results[c.name]?.value || "", ...(decision.results[c.name]?.ok === undefined ? {} : { ok: decision.results[c.name].ok }) })).filter((r) => r.value || r.ok !== undefined);
    const r = await run(() => procurement.decideInspection(selected.id, { decision: decision.decision, reason: decision.reason, severity: decision.severity, results }));
    if (r) {
      setSelected(null);
      setDecision({ decision: "ACCEPT", reason: "", severity: "MEDIUM", results: {} });
      setMessage(`Inspection ${r.status.toLowerCase().replace(/_/g, " ")}.${r.quality_issue_ref ? ` Quality record ${r.quality_issue_ref} raised.` : ""}${r.decision_warnings?.length ? ` Note: ${r.decision_warnings.join("; ")}.` : ""}${r.suggest_return ? " You can now return the goods to the vendor." : ""}`);
      if (r.suggest_return) setRet({ ...EMPTY_RETURN, inspection_id: String(r.id), reason: decision.reason });
    }
  };

  return (
    <section>
      <div className="mb-4">
        <h1 className="m-0 text-2xl font-semibold">Receiving and inspection</h1>
        <p className="m-0 mt-1 text-sm text-muted">Check what arrived against the order, inspect samples, and send back what fails.</p>
      </div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <div className="mb-4"><SavedViews label="Receiving views" views={TABS.map(([key, label]) => ({ key, label }))} value={tab} onChange={(key) => { setTab(key); setSelected(null); }} /></div>

      {tab === "inspect" ? (
        <div className="panel">
          <table aria-label="Awaiting inspection">
            <thead><tr><th>Order</th><th>Vendor</th><th>Item</th><th>Lot</th><th>Quantity</th><th>Sample</th><th>Certificate</th><th></th></tr></thead>
            <tbody>
              {inspections.map((i) => <tr key={i.id}><td>{i.order}</td><td>{i.vendor}</td><td>{i.item}</td><td>{i.lot_number}</td><td>{i.quantity}</td><td>{i.sample_size}</td><td>{i.certificate_ref || "none"}</td><td><button className="link" onClick={() => setSelected(i)}>Inspect {i.lot_number}</button></td></tr>)}
              {!inspections.length ? <tr><td colSpan="8">Nothing is waiting for inspection.</td></tr> : null}
            </tbody>
          </table>
          {selected ? (
            <div className="panel" aria-label={`Inspection of ${selected.lot_number}`}>
              <h3>Inspect lot {selected.lot_number} of {selected.item} ({selected.quantity})</h3>
              {selected.warnings.length ? <ul className="warn">{selected.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : null}
              {selected.characteristics.map((c) => (
                <div key={c.name} className="grid">
                  <label className="field"><span>{c.name} ({c.spec || "no specification"})</span><input aria-label={`Result for ${c.name}`} value={decision.results[c.name]?.value || ""} onChange={(e) => setDecision({ ...decision, results: { ...decision.results, [c.name]: { ...decision.results[c.name], value: e.target.value } } })} /></label>
                  <label className="field"><span>{c.name} meets the specification</span><input type="checkbox" checked={decision.results[c.name]?.ok === true} onChange={(e) => setDecision({ ...decision, results: { ...decision.results, [c.name]: { ...decision.results[c.name], ok: e.target.checked } } })} /></label>
                </div>
              ))}
              <div className="grid">
                <label className="field">
                  <span>Decision</span>
                  <select value={decision.decision} onChange={(e) => setDecision({ ...decision, decision: e.target.value })}>
                    <option value="ACCEPT">Accept: release the lot</option><option value="ACCEPT_WITH_DEVIATION">Accept with a deviation</option><option value="REJECT">Reject: keep it in quarantine</option>
                  </select>
                </label>
                <label className="field"><span>Reason (needed to reject or accept with a deviation)</span><input value={decision.reason} onChange={(e) => setDecision({ ...decision, reason: e.target.value })} /></label>
                <label className="field">
                  <span>Severity of the quality record</span>
                  <select value={decision.severity} onChange={(e) => setDecision({ ...decision, severity: e.target.value })}><option>LOW</option><option>MEDIUM</option><option>HIGH</option><option>CRITICAL</option></select>
                </label>
              </div>
              <button className="btn" disabled={busy} onClick={decide}>Record decision</button>
              <button className="btn ghost" onClick={() => setSelected(null)}>Close</button>
            </div>
          ) : null}
        </div>
      ) : null}

      {tab === "review" ? (
        <div className="panel">
          <h3>Received outside the tolerance</h3>
          <table aria-label="Over-delivery">
            <thead><tr><th>Order</th><th>Vendor</th><th>Item</th><th>Quantity</th><th>What was found</th><th></th></tr></thead>
            <tbody>
              {review.over.map((r) => (
                <tr key={r.receipt_id}><td>{r.order}</td><td>{r.vendor}</td><td>{r.item}</td><td>{r.quantity}</td><td>{r.note}</td>
                  <td><input aria-label={`Review note for receipt ${r.receipt_id}`} value={reviewNote[r.receipt_id] || ""} onChange={(e) => setReviewNote({ ...reviewNote, [r.receipt_id]: e.target.value })} />{" "}
                    <button className="btn ghost" disabled={busy || !reviewNote[r.receipt_id]} onClick={() => run(() => procurement.reviewReceipt(r.receipt_id, { note: reviewNote[r.receipt_id] }), "Receipt reviewed")}>Mark reviewed</button></td></tr>
              ))}
              {!review.over.length ? <tr><td colSpan="6">Nothing outside the limits is waiting.</td></tr> : null}
            </tbody>
          </table>
          <h3>Closed short</h3>
          <table aria-label="Closed short">
            <thead><tr><th>Order</th><th>Vendor</th><th>Item</th><th>Ordered</th><th>Received</th><th>Short</th></tr></thead>
            <tbody>
              {review.under.map((r) => <tr key={`${r.order}-${r.line_no}`}><td>{r.order}</td><td>{r.vendor}</td><td>{r.item}</td><td>{r.ordered}</td><td>{r.received}</td><td>{r.short_percent}% (limit {r.limit_percent}%)</td></tr>)}
              {!review.under.length ? <tr><td colSpan="6">No order was closed short beyond the limit.</td></tr> : null}
            </tbody>
          </table>
        </div>
      ) : null}

      {tab === "returns" ? (
        <div className="panel">
          <table aria-label="Returns">
            <thead><tr><th>Return</th><th>Order</th><th>Vendor</th><th>Status</th><th>Expected</th><th>Goods</th><th></th></tr></thead>
            <tbody>
              {returns.map((r) => (
                <tr key={r.id}><td>{r.number}</td><td>{r.order}</td><td>{r.vendor}</td><td>{r.status}</td><td>{r.expectation.toLowerCase()}</td><td>{r.lines.map((l) => `${l.quantity} ${l.item} lot ${l.lot_number}`).join(", ")}</td>
                  <td>
                    {r.status === "DRAFT" ? <><button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.shipReturn(r.number), `${r.number} shipped`)}>Ship {r.number}</button> <button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.cancelReturn(r.number, { reason: "Cancelled before shipping" }), `${r.number} cancelled`)}>Cancel {r.number}</button></> : null}
                    {r.status === "SHIPPED" ? <><input aria-label={`Outcome of ${r.number}`} placeholder="Credit or replacement received" value={closing.outcome_note} onChange={(e) => setClosing({ ...closing, outcome_note: e.target.value })} /> <input aria-label={`Credit reference of ${r.number}`} placeholder="Credit note" value={closing.credit_reference} onChange={(e) => setClosing({ ...closing, credit_reference: e.target.value })} /> <button className="btn" disabled={busy || !closing.outcome_note} onClick={() => run(() => procurement.closeReturn(r.number, closing), `${r.number} closed`)}>Close {r.number}</button></> : null}
                  </td></tr>
              ))}
              {!returns.length ? <tr><td colSpan="7">No returns yet.</td></tr> : null}
            </tbody>
          </table>
          <h3>Return goods to a vendor</h3>
          <div className="grid">
            <label className="field"><span>Order</span><input value={ret.order} onChange={(e) => setRet({ ...ret, order: e.target.value })} /></label>
            <label className="field"><span>Order line</span><input type="number" value={ret.line} onChange={(e) => setRet({ ...ret, line: e.target.value })} /></label>
            <label className="field"><span>Lot</span><input value={ret.lot_number} onChange={(e) => setRet({ ...ret, lot_number: e.target.value })} /></label>
            <label className="field"><span>Quantity to return</span><input type="number" value={ret.quantity} onChange={(e) => setRet({ ...ret, quantity: e.target.value })} /></label>
            <label className="field"><span>Taken from location</span><input value={ret.location} onChange={(e) => setRet({ ...ret, location: e.target.value })} /></label>
            <label className="field"><span>Why they go back</span><input value={ret.reason} onChange={(e) => setRet({ ...ret, reason: e.target.value })} /></label>
            <label className="field"><span>From inspection (optional)</span><input value={ret.inspection_id} onChange={(e) => setRet({ ...ret, inspection_id: e.target.value })} /></label>
            <label className="field">
              <span>What is expected</span>
              <select value={ret.expectation} onChange={(e) => setRet({ ...ret, expectation: e.target.value })}><option value="CREDIT">A credit</option><option value="REPLACEMENT">A replacement</option></select>
            </label>
          </div>
          <button className="btn" disabled={busy || !ret.location || (!ret.inspection_id && (!ret.order || !ret.quantity))} onClick={async () => {
            const body = ret.inspection_id ? { inspection_id: Number(ret.inspection_id), location: ret.location, reason: ret.reason || undefined, expectation: ret.expectation } : { order: ret.order, reason: ret.reason, expectation: ret.expectation, lines: [{ line: Number(ret.line), lot_number: ret.lot_number, quantity: Number(ret.quantity), location: ret.location }] };
            const r = await run(() => procurement.createReturn(body), "Return drafted");
            if (r) { setRet(EMPTY_RETURN); if (r.warnings?.length) setMessage(`Return drafted. Note: ${r.warnings.join("; ")}`); }
          }}>Draft the return</button>
        </div>
      ) : null}

      {tab === "setup" ? (
        <div className="panel">
          <h3>Inspection plans</h3>
          <table aria-label="Inspection plans">
            <thead><tr><th>Item</th><th>Vendor</th><th>Sample</th><th>Certificate</th><th>Characteristics</th><th></th></tr></thead>
            <tbody>
              {plans.map((p) => <tr key={p.id}><td>{p.item_number}</td><td>{p.vendor || "any"}</td><td>{p.sample_percent}%</td><td>{p.certificate_required ? "required" : ""}</td><td>{p.characteristics.map((c) => c.name).join(", ")}</td><td><button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.deletePlan(p.id))}>Delete plan for {p.item_number}</button></td></tr>)}
              {!plans.length ? <tr><td colSpan="6">No item is inspected on arrival yet.</td></tr> : null}
            </tbody>
          </table>
          <div className="grid">
            <label className="field"><span>Item to inspect</span><input value={plan.item} onChange={(e) => setPlan({ ...plan, item: e.target.value })} /></label>
            <label className="field"><span>Only from vendor (optional)</span><input value={plan.vendor} onChange={(e) => setPlan({ ...plan, vendor: e.target.value })} /></label>
            <label className="field"><span>Plan name</span><input value={plan.name} onChange={(e) => setPlan({ ...plan, name: e.target.value })} /></label>
            <label className="field"><span>Sample percent</span><input type="number" value={plan.sample_percent} onChange={(e) => setPlan({ ...plan, sample_percent: e.target.value })} /></label>
            <label className="field"><span>Certificate of conformance needed</span><input type="checkbox" checked={plan.certificate_required} onChange={(e) => setPlan({ ...plan, certificate_required: e.target.checked })} /></label>
            <label className="field"><span>Characteristics (name, specification per line)</span><textarea rows="3" value={plan.characteristics} onChange={(e) => setPlan({ ...plan, characteristics: e.target.value })} /></label>
          </div>
          <button className="btn" disabled={busy || !plan.item} onClick={async () => {
            const characteristics = plan.characteristics.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => { const [name, spec] = l.split(",").map((x) => x.trim()); return { name, spec: spec || "" }; });
            const r = await run(() => procurement.savePlan({ item: plan.item, ...(plan.vendor ? { vendor: plan.vendor } : {}), name: plan.name, sample_percent: Number(plan.sample_percent), certificate_required: plan.certificate_required, characteristics }), "Plan saved");
            if (r) setPlan(EMPTY_PLAN);
          }}>Add plan</button>

          <h3>Over- and under-delivery limits</h3>
          <p className="subtle">Customer-wide: {tol.defaults.over_percent}% over, {tol.defaults.under_percent}% under. A delivery outside the limit is kept and put on the review list.</p>
          <div className="grid">
            <label className="field"><span>Customer-wide over limit (%)</span><input type="number" placeholder={String(tol.defaults.over_percent)} value={defaults.over} onChange={(e) => setDefaults({ ...defaults, over: e.target.value })} /></label>
            <label className="field"><span>Customer-wide under limit (%)</span><input type="number" placeholder={String(tol.defaults.under_percent)} value={defaults.under} onChange={(e) => setDefaults({ ...defaults, under: e.target.value })} /></label>
          </div>
          <button className="btn ghost" disabled={busy || (defaults.over === "" && defaults.under === "")} onClick={async () => { const r = await run(() => procurement.updateSettings({ ...(defaults.over !== "" ? { default_over_percent: Number(defaults.over) } : {}), ...(defaults.under !== "" ? { default_under_percent: Number(defaults.under) } : {}) }), "Customer-wide limits saved"); if (r) setDefaults({ over: "", under: "" }); }}>Save customer-wide limits</button>
          <table aria-label="Limits">
            <thead><tr><th>Item</th><th>Vendor</th><th>Over</th><th>Under</th><th></th></tr></thead>
            <tbody>
              {tol.items.map((t) => <tr key={t.id}><td>{t.item || "any"}</td><td>{t.vendor || "any"}</td><td>{t.over_percent}%</td><td>{t.under_percent}%</td><td><button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.deleteTolerance(t.id))}>Remove limit {t.id}</button></td></tr>)}
            </tbody>
          </table>
          <div className="grid">
            <label className="field"><span>Limit for item</span><input value={newTol.item} onChange={(e) => setNewTol({ ...newTol, item: e.target.value })} /></label>
            <label className="field"><span>Limit for vendor</span><input value={newTol.vendor} onChange={(e) => setNewTol({ ...newTol, vendor: e.target.value })} /></label>
            <label className="field"><span>Over by up to (%)</span><input type="number" value={newTol.over_percent} onChange={(e) => setNewTol({ ...newTol, over_percent: e.target.value })} /></label>
            <label className="field"><span>Under by up to (%)</span><input type="number" value={newTol.under_percent} onChange={(e) => setNewTol({ ...newTol, under_percent: e.target.value })} /></label>
          </div>
          <button className="btn" disabled={busy || (!newTol.item && !newTol.vendor)} onClick={async () => { const r = await run(() => procurement.saveTolerance({ ...(newTol.item ? { item: newTol.item } : {}), ...(newTol.vendor ? { vendor: newTol.vendor } : {}), over_percent: Number(newTol.over_percent || 0), under_percent: Number(newTol.under_percent || 0) }), "Limit saved"); if (r) setNewTol({ item: "", vendor: "", over_percent: "", under_percent: "" }); }}>Add limit</button>
        </div>
      ) : null}
    </section>
  );
}
