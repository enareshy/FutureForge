import React, { useCallback, useEffect, useState } from "react";
import { properties } from "../api.js";
import CreatePanel from "../components/CreatePanel.jsx";

// Administration of custom properties. A customer's administrator adds fields for that customer only;
// the platform team can also add global fields that every customer gets.
const EMPTY = { code: "", label: "", data_type: "text", options: "", required: false, show_in_list: false, scope: "customer" };

export default function PropertiesAdminPage({ canGlobal = false }) {
  const [kinds, setKinds] = useState([]);
  const [dataTypes, setDataTypes] = useState([]);
  const [kind, setKind] = useState("");
  const [items, setItems] = useState([]);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const loadKinds = useCallback(async () => {
    try {
      const result = await properties.kinds();
      setKinds(result.items);
      setDataTypes(result.data_types);
      setKind((current) => current || result.items[0]?.code || "");
    } catch (err) {
      setError(err.message);
    }
  }, []);

  const loadItems = useCallback(async () => {
    if (!kind) return;
    try {
      setItems((await properties.definitions(kind, true)).items);
    } catch (err) {
      setError(err.message);
    }
  }, [kind]);

  useEffect(() => { loadKinds(); }, [loadKinds]);
  useEffect(() => { loadItems(); }, [loadItems]);

  async function run(action) {
    setBusy(true);
    setError("");
    try {
      await action();
      await loadItems();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const add = () =>
    run(async () => {
      const body = { ...form, object_kind: kind, options: form.data_type === "list" ? form.options.split(",").map((o) => o.trim()).filter(Boolean) : [] };
      await properties.create(body);
      setForm(EMPTY);
    });

  const bind = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));

  return (
    <section>
      <h1 className="m-0 mb-4 text-2xl font-semibold">Custom properties</h1>
      <p className="subtle">
        Add your own fields to existing records. A field you add is visible only to your organisation. Fields marked global are added by the platform team and every customer gets them.
      </p>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <label className="field">
        <span>Kind of record</span>
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          {kinds.map((k) => <option key={k.code} value={k.code}>{k.label}</option>)}
        </select>
      </label>

      <CreatePanel title="Add a property">
        <div className="grid">
          <label className="field"><span>Label</span><input value={form.label} onChange={bind("label")} /></label>
          <label className="field"><span>Code (lower case, no spaces)</span><input value={form.code} onChange={bind("code")} /></label>
          <label className="field">
            <span>Type</span>
            <select value={form.data_type} onChange={bind("data_type")}>{dataTypes.map((t) => <option key={t}>{t}</option>)}</select>
          </label>
          {form.data_type === "list" ? <label className="field"><span>Options (comma separated)</span><input value={form.options} onChange={bind("options")} /></label> : null}
          <label className="field"><span>Required</span><input type="checkbox" checked={form.required} onChange={bind("required")} /></label>
          <label className="field"><span>Show as a column in lists</span><input type="checkbox" checked={form.show_in_list} onChange={bind("show_in_list")} /></label>
          {canGlobal ? (
            <label className="field">
              <span>Applies to</span>
              <select value={form.scope} onChange={bind("scope")}>
                <option value="customer">This customer only</option>
                <option value="global">Every customer (global)</option>
              </select>
            </label>
          ) : null}
        </div>
        <button className="btn" disabled={busy || !form.label || !form.code} onClick={add}>Add property</button>
      </CreatePanel>

      <table className="table">
        <thead><tr><th>Label</th><th>Code</th><th>Type</th><th>Scope</th><th>Required</th><th>In lists</th><th>Active</th><th /></tr></thead>
        <tbody>
          {items.map((d) => {
            const locked = d.scope === "global" && !canGlobal;
            return (
              <tr key={d.id}>
                <td>{d.label}</td>
                <td className="mono">{d.code}</td>
                <td className="mono">{d.data_type}{d.options.length ? ` (${d.options.join(", ")})` : ""}</td>
                <td>{d.scope === "global" ? "Global" : "Own"}</td>
                <td>{d.required ? "Yes" : "No"}</td>
                <td>{d.show_in_list ? "Yes" : "No"}</td>
                <td>{d.active ? "Yes" : "No"}</td>
                <td>
                  {locked ? null : (
                    <>
                      <button className="btn ghost" disabled={busy} onClick={() => run(() => properties.update(d.id, { show_in_list: !d.show_in_list }))}>{d.show_in_list ? "Hide column" : "Show column"}</button>
                      <button className="btn ghost" disabled={busy} onClick={() => run(() => properties.update(d.id, { active: !d.active }))}>{d.active ? "Switch off" : "Switch on"}</button>
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
