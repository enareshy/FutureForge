import React, { useCallback, useEffect, useState } from "react";
import { registryLimits } from "../api.js";

// Super Admin: how many expression indexes a customer's registry may carry for fields flagged "heavy". The size classes and their
// numbers are data an operator edits here (nothing is fixed in code); one customer may also get its own number (its plan).
// Going over is only a warning to that customer's admin when they publish, never a block.

const BLANK = { class_key: "", name: "", expression_index_limit: "", sort_order: "", is_default: false };

export function SizeClasses() {
  const [items, setItems] = useState(null);
  const [form, setForm] = useState(BLANK);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setItems((await registryLimits.classes()).items || []);
    } catch (err) {
      setError(err.message);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function act(fn, done) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await fn();
      if (res?.items) setItems(res.items);
      setNotice(done);
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const save = (c) => act(() => registryLimits.saveClass(c.class_key, { name: c.name, expression_index_limit: Number(c.expression_index_limit), sort_order: c.sort_order === "" || c.sort_order == null ? undefined : Number(c.sort_order), is_default: c.is_default }), `Size class ${c.class_key} saved.`);
  const edit = (key, patch) => setItems(items.map((c) => (c.class_key === key ? { ...c, ...patch } : c)));

  if (!items) return error ? <p className="error" role="alert">{error}</p> : <p className="sub">Loading size classes…</p>;
  return (
    <div className="panel">
      <h3>Size classes and index limits</h3>
      <p className="sub">
        Fields a customer flags as heavy can get an index on their records, and every index slows that customer's writes. Each size class
        says how many a customer in it may have; a customer over its limit sees a warning when it publishes (nothing is blocked). A customer
        with no class follows the default class.
      </p>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {notice ? <p className="sub" role="status">{notice}</p> : null}
      <table aria-label="Size classes">
        <thead><tr><th>Key</th><th>Name</th><th>Index limit</th><th>Order</th><th>Default</th><th>Customers</th><th /></tr></thead>
        <tbody>
          {items.map((c) => (
            <tr key={c.class_key}>
              <td className="mono">{c.class_key}</td>
              <td><input aria-label={`Name of ${c.class_key}`} value={c.name} onChange={(e) => edit(c.class_key, { name: e.target.value })} /></td>
              <td><input aria-label={`Index limit of ${c.class_key}`} type="number" min="0" value={c.expression_index_limit} onChange={(e) => edit(c.class_key, { expression_index_limit: e.target.value })} /></td>
              <td><input aria-label={`Order of ${c.class_key}`} type="number" value={c.sort_order} onChange={(e) => edit(c.class_key, { sort_order: e.target.value })} /></td>
              <td>
                <input aria-label={`${c.class_key} is the default`} type="radio" name="default-class" checked={c.is_default} disabled={busy}
                  onChange={() => act(() => registryLimits.saveClass(c.class_key, { name: c.name, expression_index_limit: Number(c.expression_index_limit), is_default: true }), `${c.class_key} is now the default class.`)} />
              </td>
              <td className="mono">{c.customers}</td>
              <td className="row">
                <button className="btn ghost" disabled={busy} onClick={() => save(c)}>Save</button>
                <button className="btn ghost" disabled={busy || c.is_default} onClick={() => act(() => registryLimits.removeClass(c.class_key), `Size class ${c.class_key} removed.`)}>Remove</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form
        className="row"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await save(form)) setForm(BLANK);
        }}
      >
        <input aria-label="New class key" placeholder="Key (e.g. XXL)" value={form.class_key} onChange={(e) => setForm({ ...form, class_key: e.target.value })} required />
        <input aria-label="New class name" placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
        <input aria-label="New class index limit" type="number" min="0" placeholder="Index limit" value={form.expression_index_limit} onChange={(e) => setForm({ ...form, expression_index_limit: e.target.value })} required />
        <button className="btn" disabled={busy}>Add size class</button>
      </form>
    </div>
  );
}

export function TenantIndexLimit({ tenant }) {
  const [classes, setClasses] = useState([]);
  const [data, setData] = useState(null);
  const [cls, setCls] = useState("");
  const [own, setOwn] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      const [c, t] = await Promise.all([registryLimits.classes(), registryLimits.tenant(tenant.id)]);
      setClasses(c.items || []);
      setData(t);
      setCls(t.size_class ?? "");
      setOwn(t.expression_index_limit ?? "");
    } catch (err) {
      setError(err.message);
    }
  }, [tenant.id]);
  useEffect(() => { load(); }, [load]);

  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const t = await registryLimits.saveTenant(tenant.id, { size_class: cls || null, expression_index_limit: own === "" ? null : Number(own) });
      setData(t);
      setNotice("Index limit saved.");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!data) return error ? <p className="error" role="alert">{error}</p> : <p className="sub">Loading index limit…</p>;
  const limit = data.index_limit;
  return (
    <form onSubmit={save}>
      <h4>Registry index limit</h4>
      {!data.has_registry ? <p className="sub">This customer has no registry yet; the setting applies once it creates one.</p> : null}
      <p className="sub">In force: <strong>{limit.limit}</strong> ({limit.source === "plan" ? "the customer's own number" : `size class ${limit.size_class} — ${limit.size_class_name}`}).</p>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {notice ? <p className="sub" role="status">{notice}</p> : null}
      <div className="row">
        <label className="field"><span>Size class</span>
          <select aria-label="Size class" value={cls} onChange={(e) => setCls(e.target.value)}>
            <option value="">Default class</option>
            {classes.map((c) => <option key={c.class_key} value={c.class_key}>{c.class_key} — {c.name} ({c.expression_index_limit})</option>)}
          </select>
        </label>
        <label className="field"><span>Own limit (plan), empty = the class's</span>
          <input aria-label="Own limit" type="number" min="0" value={own} onChange={(e) => setOwn(e.target.value)} />
        </label>
        <button className="btn" disabled={busy || !data.has_registry}>Save</button>
      </div>
    </form>
  );
}
