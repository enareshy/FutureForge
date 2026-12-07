import React, { useCallback, useEffect, useState } from "react";
import { mes } from "../../api.js";

// Changeover times: how long a machine takes to move from one setup group to another, per work centre or for all. A pair that is not here costs nothing.
export default function Changeovers() {
  const [items, setItems] = useState([]);
  const [form, setForm] = useState({ node: "", from_group: "", to_group: "", minutes: "" });
  const [error, setError] = useState("");
  const load = useCallback(() => mes.changeovers().then((d) => setItems(d.items || [])).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  async function save(e) {
    e.preventDefault();
    setError("");
    try {
      await mes.saveChangeover({ ...(form.node.trim() ? { node: form.node.trim() } : {}), from_group: form.from_group.trim(), to_group: form.to_group.trim(), minutes: Number(form.minutes) });
      setForm({ node: form.node, from_group: "", to_group: "", minutes: "" });
      await load();
    } catch (err) { setError(err.message); }
  }
  async function remove(c) {
    setError("");
    try { await mes.deleteChangeover(c.id); await load(); } catch (err) { setError(err.message); }
  }
  return (
    <section className="panel" aria-label="Changeover times">
      <h3>Changeover times</h3>
      <p className="muted">Give operations a setup group on the process plan. When a machine moves from one group to another, the scheduler adds this time before the operation. A pair that is not listed costs nothing.</p>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <table aria-label="Changeover times">
        <thead><tr><th>Work centre</th><th>From</th><th>To</th><th>Minutes</th><th /></tr></thead>
        <tbody>
          {items.map((c) => (
            <tr key={c.id}>
              <td>{c.node_code || "All work centres"}</td><td>{c.from_group}</td><td>{c.to_group}</td><td>{c.minutes}</td>
              <td><button type="button" className="btn ghost" aria-label={`Delete ${c.from_group} to ${c.to_group} at ${c.node_code || "all work centres"}`} onClick={() => remove(c)}>Delete</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="row" onSubmit={save}>
        <label className="field"><span>Work centre code (empty: all)</span><input value={form.node} onChange={set("node")} /></label>
        <label className="field"><span>From setup group</span><input value={form.from_group} onChange={set("from_group")} /></label>
        <label className="field"><span>To setup group</span><input value={form.to_group} onChange={set("to_group")} /></label>
        <label className="field"><span>Minutes</span><input type="number" min="0" value={form.minutes} onChange={set("minutes")} /></label>
        <button type="submit" className="btn">Save changeover time</button>
      </form>
    </section>
  );
}
