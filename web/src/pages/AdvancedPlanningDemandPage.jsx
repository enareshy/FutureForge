import React, { useCallback, useEffect, useState } from "react";
import { advancedPlanning } from "../api.js";

const EMPTY = { item: "", quantity: "", due_date: "", customer: "", priority: "3", notes: "", variant: "" };

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("The file could not be read"));
    reader.readAsText(file);
  });
}

// Customer demand: what has been ordered, entered here or imported from a file. Planning reads this to see what is covered.
export default function AdvancedPlanningDemandPage() {
  const [rows, setRows] = useState([]);
  const [filter, setFilter] = useState({ customer: "", status: "" });
  const [paging, setPaging] = useState({ page: 1, total: 0, size: 50 });
  const [form, setForm] = useState(EMPTY);
  const [editing, setEditing] = useState(null);
  const [file, setFile] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback((f = filter, page = 1) => {
    const qs = new URLSearchParams();
    if (page > 1) qs.set("page", String(page));
    if (f.customer) qs.set("customer", f.customer);
    if (f.status) qs.set("status", f.status);
    const text = qs.toString();
    return advancedPlanning.demandList(text ? `?${text}` : "").then((d) => { setRows(d.items || []); setPaging({ page: d.page || page, total: d.total || 0, size: d.page_size || 50 }); }).catch((e) => setError(e.message));
  }, [filter]);
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  async function save(e) {
    e.preventDefault();
    setError(""); setMessage("");
    const body = { item: form.item.trim(), quantity: Number(form.quantity), due_date: form.due_date, priority: Number(form.priority) };
    if (form.customer.trim()) body.customer = form.customer.trim();
    if (form.notes.trim()) body.notes = form.notes.trim();
    if (form.variant.trim() || editing) body.variant = form.variant.trim();
    try {
      const saved = editing ? await advancedPlanning.updateDemand(editing, body) : await advancedPlanning.createDemand(body);
      setMessage(`Demand ${saved.number} saved.`);
      setForm(EMPTY); setEditing(null);
      await load();
    } catch (err) { setError(err.message); }
  }

  function edit(row) {
    setEditing(row.number); setError(""); setMessage("");
    setForm({ item: row.item || "", quantity: String(row.quantity ?? ""), due_date: row.due_date || "", customer: row.customer || "", priority: String(row.priority ?? 3), notes: row.notes || "", variant: row.variant || "" });
  }

  async function cancel(row) {
    setError(""); setMessage("");
    try { await advancedPlanning.cancelDemand(row.number); setMessage(`Demand ${row.number} cancelled.`); await load(); } catch (err) { setError(err.message); }
  }

  async function runImport(dry) {
    setError(""); setMessage("");
    if (!file) { setError("Choose a file first"); return; }
    try {
      const text = await readFile(file);
      const format = /\.json$/i.test(file.name) ? "json" : "csv";
      const r = await advancedPlanning.importDemand({ format, text, dry_run: dry });
      setResult(r);
      if (!dry) await load();
    } catch (err) { setError(err.message); }
  }

  const summary = result && `${result.dry_run ? "Dry run: " : "Imported: "}${result.created} ${result.dry_run ? "would be " : ""}created, ${result.updated} updated, ${result.unchanged} unchanged, ${result.failed} refused`;

  return (
    <section>
      <h1 className="m-0 mb-4 text-2xl font-semibold">Customer demand</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}

      <form className="panel" onSubmit={(e) => { e.preventDefault(); load(); }}>
        <label>Customer <input value={filter.customer} onChange={(e) => setFilter({ ...filter, customer: e.target.value })} /></label>
        <label>Status
          <select value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })}>
            <option value="">All</option><option value="OPEN">Open</option><option value="PLANNED">Planned</option><option value="DONE">Done</option><option value="CANCELLED">Cancelled</option>
          </select>
        </label>
        <button className="btn ghost" type="submit">Filter</button>
      </form>

      <table aria-label="Demand">
        <thead><tr><th>Number</th><th>Item</th><th>Customer</th><th>Variant</th><th>Quantity</th><th>Due</th><th>Priority</th><th>Status</th><th>Source</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{r.number}</td><td>{r.item}</td><td>{r.customer}</td><td>{r.variant}</td><td>{r.quantity} {r.uom}</td><td>{r.due_date}</td><td>{r.priority}</td><td>{r.status}</td><td>{r.source}</td>
              <td>{r.status === "OPEN" && (<>
                <button className="btn ghost" type="button" onClick={() => edit(r)} aria-label={`Edit ${r.number}`}>Edit</button>{" "}
                <button className="btn ghost" type="button" onClick={() => cancel(r)} aria-label={`Cancel ${r.number}`}>Cancel</button>
              </>)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {paging.total > paging.size && (
        <p>
          <button className="btn ghost" type="button" disabled={paging.page <= 1} onClick={() => load(filter, paging.page - 1)}>Previous page</button>{" "}
          <span>Page {paging.page} of {Math.ceil(paging.total / paging.size)}</span>{" "}
          <button className="btn ghost" type="button" disabled={paging.page >= Math.ceil(paging.total / paging.size)} onClick={() => load(filter, paging.page + 1)}>Next page</button>
        </p>
      )}

      <form className="panel" onSubmit={save}>
        <h3>{editing ? `Edit ${editing}` : "Add demand"}</h3>
        <label>Item <input value={form.item} onChange={set("item")} /></label>
        <label>Quantity <input type="number" value={form.quantity} onChange={set("quantity")} /></label>
        <label>Due date <input type="date" value={form.due_date} onChange={set("due_date")} /></label>
        <label>Customer name <input value={form.customer} onChange={set("customer")} /></label>
        <label>Priority <input type="number" value={form.priority} onChange={set("priority")} /></label>
        <label>Variant <input value={form.variant} onChange={set("variant")} /></label>
        <label>Notes <input value={form.notes} onChange={set("notes")} /></label>
        <button className="btn" type="submit">Save demand</button>
        {editing && <button className="btn ghost" type="button" onClick={() => { setEditing(null); setForm(EMPTY); }}>Stop editing</button>}
      </form>

      <div className="panel">
        <h3>Import from a file</h3>
        <p className="muted">A CSV or JSON file with item, quantity and due date for each line. Run a dry run first to see what would happen.</p>
        <label>Demand file <input type="file" accept=".csv,.json,text/csv,application/json" onChange={(e) => { setFile(e.target.files?.[0] || null); setResult(null); }} /></label>
        <button className="btn ghost" type="button" onClick={() => runImport(true)}>Dry run</button>{" "}
        <button className="btn" type="button" onClick={() => runImport(false)}>Import</button>
        {result && (<>
          <p>{summary}</p>
          <table aria-label="Import result">
            <thead><tr><th>Row</th><th>Result</th><th>Number</th><th>Reason</th></tr></thead>
            <tbody>{result.rows.map((r) => <tr key={r.row}><td>{r.row}</td><td>{r.status}</td><td>{r.number || ""}</td><td>{r.message || ""}</td></tr>)}</tbody>
          </table>
        </>)}
      </div>
    </section>
  );
}
