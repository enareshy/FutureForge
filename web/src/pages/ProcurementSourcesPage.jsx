import React, { useCallback, useEffect, useState } from "react";
import { procurement } from "../api.js";
import { SavedViews } from "../ui/index.ts";

// The two ways a requisition can start without anyone asking for it. Reorder points: each item has a point and an "order up to" quantity, and the items at or below
// their point are offered as one requisition. Released changes: the parts a released change order makes new revisions of that nothing covers, offered with the change
// number (the quantity is yours to enter: a change order says which parts change, not how many are needed). Nothing is created until you press the button.
const TABS = [["reorder", "Reorder proposals"], ["points", "Reorder points"], ["changes", "From released changes"]];

export default function ProcurementSourcesPage() {
  const [tab, setTab] = useState("reorder");
  const [proposals, setProposals] = useState(null);
  const [picked, setPicked] = useState({});
  const [points, setPoints] = useState([]);
  const [point, setPoint] = useState({ item: "", reorder_point: "", order_up_to: "", preferred_vendor: "" });
  const [changes, setChanges] = useState(null);
  const [days, setDays] = useState("60");
  const [qty, setQty] = useState({});
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      if (tab === "reorder") setProposals(await procurement.reorderProposals());
      if (tab === "points") setPoints((await procurement.reorderPoints()).items || []);
      if (tab === "changes") setChanges(await procurement.changeProposals(days));
    } catch (err) {
      setError(err.message);
    }
  }, [tab, days]);
  useEffect(() => { load(); }, [load]);

  async function guard(fn, done) {
    setError("");
    setMessage("");
    try {
      const r = await fn();
      if (done) setMessage(typeof done === "function" ? done(r) : done);
      await load();
      return r;
    } catch (err) {
      setError(err.message);
      return null;
    }
  }

  return (
    <section>
      <div className="mb-4">
        <h1 className="m-0 text-2xl font-semibold">Reorders and changes</h1>
        <p className="m-0 mt-1 text-sm text-muted">Purchases proposed by reorder points and by released engineering changes, for a buyer to confirm.</p>
      </div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}
      <div className="mb-4"><SavedViews label="Views" views={TABS.map(([key, label]) => ({ key, label }))} value={tab} onChange={(key) => { setTab(key); setMessage(""); }} /></div>

      {tab === "reorder" && proposals ? (
        <div className="panel">
          <p className="muted">{proposals.note}</p>
          <table aria-label="Reorder proposals">
            <thead><tr><th /><th>Item</th><th>On hand</th><th>On order</th><th>On requisition</th><th>Available</th><th>Point</th><th>Order up to</th><th>Quantity</th><th>Vendor</th></tr></thead>
            <tbody>
              {proposals.items.map((p) => (
                <tr key={p.item}>
                  <td><input type="checkbox" aria-label={`Order ${p.item}`} checked={picked[p.item] !== undefined} onChange={(e) => setPicked((x) => { const n = { ...x }; if (e.target.checked) n[p.item] = String(p.suggested_quantity); else delete n[p.item]; return n; })} /></td>
                  <td>{p.item} {p.name}</td><td>{p.on_hand}</td><td>{p.on_order}</td><td>{p.on_requisition}</td><td>{p.available}</td><td>{p.reorder_point}</td><td>{p.order_up_to}</td>
                  <td>{picked[p.item] !== undefined ? <input aria-label={`Quantity of ${p.item}`} type="number" min="0" value={picked[p.item]} onChange={(e) => setPicked({ ...picked, [p.item]: e.target.value })} /> : p.suggested_quantity}</td>
                  <td>{p.preferred_vendor || "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!proposals.items.length ? <p>Nothing is at its reorder point.</p> : null}
          <button className="btn" disabled={!Object.keys(picked).length} onClick={() => guard(async () => { const r = await procurement.reorderRequisition({ items: Object.entries(picked).map(([item, quantity]) => ({ item, quantity: Number(quantity) })) }); setPicked({}); return r; }, (r) => `Requisition ${r.number} made from the reorder proposals.`)}>Make a requisition from the checked items</button>
        </div>
      ) : null}

      {tab === "points" ? (
        <div className="panel">
          <table aria-label="Reorder points">
            <thead><tr><th>Item</th><th>Reorder point</th><th>Order up to</th><th>Preferred vendor</th><th /></tr></thead>
            <tbody>{points.map((p) => <tr key={p.item}><td>{p.item} {p.name}</td><td>{p.reorder_point}</td><td>{p.order_up_to}</td><td>{p.preferred_vendor || "-"}</td><td><button className="btn ghost" onClick={() => guard(() => procurement.deleteReorderPoint(p.item), "Reorder point removed.")}>Remove {p.item}</button></td></tr>)}</tbody>
          </table>
          <div className="row">
            <label><span>Item</span><input value={point.item} onChange={(e) => setPoint({ ...point, item: e.target.value })} /></label>
            <label><span>Reorder point</span><input type="number" min="0" value={point.reorder_point} onChange={(e) => setPoint({ ...point, reorder_point: e.target.value })} /></label>
            <label><span>Order up to</span><input type="number" min="0" value={point.order_up_to} onChange={(e) => setPoint({ ...point, order_up_to: e.target.value })} /></label>
            <label><span>Preferred vendor</span><input value={point.preferred_vendor} onChange={(e) => setPoint({ ...point, preferred_vendor: e.target.value })} /></label>
            <button className="btn" disabled={!point.item || point.reorder_point === "" || point.order_up_to === ""} onClick={() => guard(async () => { const r = await procurement.saveReorderPoint({ item: point.item, reorder_point: Number(point.reorder_point), order_up_to: Number(point.order_up_to), ...(point.preferred_vendor ? { preferred_vendor: point.preferred_vendor } : {}) }); setPoint({ item: "", reorder_point: "", order_up_to: "", preferred_vendor: "" }); return r; }, "Reorder point saved.")}>Save reorder point</button>
          </div>
        </div>
      ) : null}

      {tab === "changes" && changes ? (
        <div className="panel">
          <p className="muted">{changes.note}</p>
          <label><span>Released in the last (days)</span><input type="number" min="1" value={days} onChange={(e) => setDays(e.target.value)} /></label>
          <table aria-label="Change proposals">
            <thead><tr><th>Change</th><th>Item</th><th>On hand</th><th>On order</th><th>Quantity needed</th><th /></tr></thead>
            <tbody>
              {changes.items.map((c) => {
                const key = `${c.change}|${c.item}`;
                return (
                  <tr key={key}>
                    <td>{c.change} {c.change_title}</td><td>{c.item} {c.name}</td><td>{c.on_hand}</td><td>{c.on_order}</td>
                    <td><input aria-label={`Quantity of ${c.item} for ${c.change}`} type="number" min="0" value={qty[key] || ""} onChange={(e) => setQty({ ...qty, [key]: e.target.value })} /></td>
                    <td><button className="btn" disabled={!(Number(qty[key]) > 0)} onClick={() => guard(() => procurement.changeRequisition({ change: c.change, lines: [{ item: c.item, quantity: Number(qty[key]) }] }), (r) => `Requisition ${r.number} made for change ${c.change}.`)}>Make a requisition for {c.item}</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!changes.items.length ? <p>No released change needs material that nothing covers.</p> : null}
          {changes.covered.length ? <p className="muted">Already covered by stock, an order or a requisition: {changes.covered.map((c) => `${c.item} (${c.change})`).join(", ")}.</p> : null}
        </div>
      ) : null}
    </section>
  );
}
