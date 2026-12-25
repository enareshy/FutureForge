import React, { useCallback, useEffect, useState } from "react";
import { advancedPlanning } from "../api.js";

const BLANK = { item: "", supply: "BUY", make_plan_code: "", preferred_vendor: "", lead_time_days: "", min_lot: "", lot_multiple: "", safety_stock: "", yield_percent: "", phantom: false };
const NUMBERS = ["lead_time_days", "min_lot", "lot_multiple", "safety_stock", "yield_percent"];

// Item planning parameters (how each item is supplied) and the planning settings.
export default function AdvancedPlanningSettingsPage() {
  const [missing, setMissing] = useState(false);
  const [items, setItems] = useState([]);
  const [form, setForm] = useState(null);
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback((m) => advancedPlanning.params(m ? "?missing=true" : "").then((d) => setItems(d.items || [])).catch((e) => setError(e.message)), []);
  useEffect(() => { load(false); advancedPlanning.settings().then(setSettings).catch((e) => setError(e.message)); }, [load]);

  const show = (m) => { setMissing(m); load(m); };
  const [co, setCo] = useState([]);
  const edit = (row) => {
    setError(""); setMessage(""); setCo([]);
    if (row.supply === "MAKE" && row.configured !== false) advancedPlanning.coproducts(row.item).then((d) => setCo((d.items || []).map((c) => ({ item: c.item, quantity: String(c.quantity), kind: c.kind })))).catch(() => {});
    setForm({ ...BLANK, ...Object.fromEntries(Object.keys(BLANK).filter((k) => row[k] != null && k !== "phantom").map((k) => [k, String(row[k])])), phantom: row.phantom === true, supply: row.supply || "BUY" });
  };
  const setF = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const editingExisting = items.some((r) => r.item === form?.item);
  async function saveCo() {
    setError(""); setMessage("");
    try {
      await advancedPlanning.saveCoproducts(form.item.trim(), { items: co.map((c) => ({ item: c.item.trim(), quantity: Number(c.quantity), kind: c.kind })) });
      setMessage(`Co-products of ${form.item.trim()} saved.`);
    } catch (err) { setError(err.message); }
  }
  async function saveParams(e) {
    e.preventDefault();
    setError(""); setMessage("");
    const body = { supply: form.supply };
    body.make_plan_code = form.supply === "MAKE" ? form.make_plan_code.trim() : "";
    body.preferred_vendor = form.preferred_vendor.trim();
    body.phantom = form.supply === "MAKE" && form.phantom === true;
    for (const k of NUMBERS) if (form[k] !== "") body[k] = Number(form[k]);
    try {
      await advancedPlanning.saveParams(form.item.trim(), body);
      setMessage(`Parameters for ${form.item.trim()} saved.`);
      setForm(null);
      await load(missing);
    } catch (err) { setError(err.message); }
  }

  async function saveSettings(e) {
    e.preventDefault();
    setError(""); setMessage("");
    try {
      const body = { horizon_days: Number(settings.horizon_days), bucket: settings.bucket, number_prefix: settings.number_prefix, number_digits: Number(settings.number_digits), count_requisitions: !!settings.count_requisitions, forecast_version: String(settings.forecast_version ?? ""), forecast_fence_days: Number(settings.forecast_fence_days ?? 14), multi_level: settings.multi_level !== false, include_forecast: settings.include_forecast !== false };
      setSettings(await advancedPlanning.saveSettings(body));
      setMessage("Planning settings saved.");
    } catch (err) { setError(err.message); }
  }
  const setS = (key) => (e) => setSettings((s) => ({ ...s, [key]: e.target.value }));

  return (
    <section>
      <h1 className="m-0 mb-4 text-2xl font-semibold">Planning settings</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}

      <div className="panel">
        <h3>Item parameters</h3>
        <button className="btn ghost" type="button" onClick={() => show(false)}>Configured items</button>{" "}
        <button className="btn ghost" type="button" onClick={() => show(true)}>Items missing parameters</button>{" "}
        <button className="btn" type="button" onClick={() => { setError(""); setMessage(""); setForm({ ...BLANK }); }}>Add parameters</button>
        <table aria-label="Item parameters">
          <thead><tr><th>Item</th><th>Name</th><th>Supply</th><th>Lead time</th><th>Note</th><th /></tr></thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.item}>
                <td>{r.item}</td><td>{r.item_name}</td><td>{r.configured ? r.supply : ""}</td><td>{r.configured ? r.lead_time_days : ""}</td>
                <td>{r.open_demand != null ? `${r.open_demand} on order from customers` : ""}</td>
                <td><button className="btn ghost" type="button" aria-label={`Edit ${r.item}`} onClick={() => edit(r)}>Edit</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        {form && (
          <form onSubmit={saveParams}>
            <label>Item <input value={form.item} readOnly={items.some((r) => r.item === form.item)} onChange={setF("item")} /></label>
            <label>Supply
              <select value={form.supply} onChange={setF("supply")}><option value="BUY">Buy</option><option value="MAKE">Make</option><option value="STOCK">Stock</option></select>
            </label>
            {form.supply === "MAKE" && <label><input type="checkbox" checked={form.phantom === true} onChange={(e) => setForm((f) => ({ ...f, phantom: e.target.checked }))} /> Phantom assembly (not stocked or ordered; its parts pass through to the parent)</label>}
            <label>Make route (plan code) <input value={form.make_plan_code} onChange={setF("make_plan_code")} /></label>
            <label>Preferred vendor <input value={form.preferred_vendor} onChange={setF("preferred_vendor")} /></label>
            <label>Lead time (days) <input type="number" value={form.lead_time_days} onChange={setF("lead_time_days")} /></label>
            <label>Min lot <input type="number" value={form.min_lot} onChange={setF("min_lot")} /></label>
            <label>Lot multiple <input type="number" value={form.lot_multiple} onChange={setF("lot_multiple")} /></label>
            <label>Safety stock <input type="number" value={form.safety_stock} onChange={setF("safety_stock")} /></label>
            <label>Yield (%) <input type="number" value={form.yield_percent} onChange={setF("yield_percent")} /></label>
            <button className="btn" type="submit">Save parameters</button>
            {form.supply === "MAKE" && editingExisting ? (
              <fieldset>
                <legend>Co-products (what one unit made also yields; counted as supply of that item)</legend>
                {co.map((c, i) => (
                  <div className="row" key={i}>
                    <label className="field"><span>{`Co-product ${i + 1} item`}</span><input value={c.item} onChange={(e) => setCo((l) => l.map((x, j) => (j === i ? { ...x, item: e.target.value } : x)))} /></label>
                    <label className="field"><span>{`Co-product ${i + 1} quantity per unit`}</span><input type="number" step="any" value={c.quantity} onChange={(e) => setCo((l) => l.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))} /></label>
                    <label className="field"><span>{`Co-product ${i + 1} kind`}</span><select value={c.kind} onChange={(e) => setCo((l) => l.map((x, j) => (j === i ? { ...x, kind: e.target.value } : x)))}><option value="CO">Co-product</option><option value="BY">By-product</option></select></label>
                    <button className="btn ghost" type="button" onClick={() => setCo((l) => l.filter((_, j) => j !== i))}>{`Remove co-product ${i + 1}`}</button>
                  </div>
                ))}
                <button className="btn ghost" type="button" onClick={() => setCo((l) => [...l, { item: "", quantity: "", kind: "CO" }])}>Add a co-product</button>{" "}
                <button className="btn" type="button" onClick={saveCo}>Save co-products</button>
              </fieldset>
            ) : null}
          </form>
        )}
      </div>

      {settings && (
        <form className="panel" onSubmit={saveSettings}>
          <h3>Planning settings</h3>
          <label>Horizon (days) <input type="number" value={settings.horizon_days} onChange={setS("horizon_days")} /></label>
          <label>Time bucket
            <select value={settings.bucket} onChange={setS("bucket")}><option value="day">Day</option><option value="week">Week</option></select>
          </label>
          <label>Demand number prefix <input value={settings.number_prefix} onChange={setS("number_prefix")} /></label>
          <label>Number digits <input type="number" value={settings.number_digits} onChange={setS("number_digits")} /></label>
          <label><input type="checkbox" checked={!!settings.count_requisitions} onChange={(e) => setSettings((s) => ({ ...s, count_requisitions: e.target.checked }))} /> Count approved requisitions as supply</label>
          <label>Active forecast version <input value={settings.forecast_version ?? ""} onChange={setS("forecast_version")} /></label>
          <label>Forecast time fence (days) <input type="number" value={settings.forecast_fence_days ?? 14} onChange={setS("forecast_fence_days")} /></label>
          <label><input type="checkbox" checked={settings.multi_level !== false} onChange={(e) => setSettings((s) => ({ ...s, multi_level: e.target.checked }))} /> Plan through bills of materials (multi-level)</label>
          <label><input type="checkbox" checked={settings.include_forecast !== false} onChange={(e) => setSettings((s) => ({ ...s, include_forecast: e.target.checked }))} /> Include forecast in planning runs</label>
          <button className="btn" type="submit">Save settings</button>
        </form>
      )}
    </section>
  );
}
