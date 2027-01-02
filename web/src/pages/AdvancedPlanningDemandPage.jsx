import React, { useCallback, useEffect, useState } from "react";
import { ProjectPicker } from "../projects/ProjectPicker.tsx";
import { advancedPlanning } from "../api.js";
import { Badge, Button, Drawer, Page } from "../ui/index.ts";

const EMPTY = { item: "", quantity: "", due_date: "", customer: "", priority: "3", notes: "", variant: "", project_id: null };
// a page opened from a project's "Add customer order" (?project=PRJ-…) adds to that project
const projectFromUrl = () => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("project"));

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
  const [panel, setPanel] = useState(null); // "form" | "import"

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
    if (form.project_id != null && !editing) body.project_id = form.project_id;
    try {
      const saved = editing ? await advancedPlanning.updateDemand(editing, body) : await advancedPlanning.createDemand(body);
      setMessage(`Demand ${saved.number} saved.`);
      setForm(EMPTY); setEditing(null); setPanel(null);
      await load();
    } catch (err) { setError(err.message); }
  }

  function edit(row) {
    setEditing(row.number); setError(""); setMessage(""); setPanel("form");
    setForm({ item: row.item || "", quantity: String(row.quantity ?? ""), due_date: row.due_date || "", customer: row.customer || "", priority: String(row.priority ?? 3), notes: row.notes || "", variant: row.variant || "" });
  }

  async function cancel(row) {
    // a cancelled customer order leaves the plan: ask first
    if (!window.confirm(`Cancel ${row.number}${row.customer ? ` for ${row.customer}` : ""}? It leaves the plan and cannot be opened again.`)) return;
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

  const TONE = { OPEN: "info", PLANNED: "good", DONE: "neutral", CANCELLED: "neutral" };
  const closePanel = () => { setPanel(null); setEditing(null); setForm(EMPTY); };

  return (
    <Page
      title="Customer demand"
      subtitle="What customers have ordered, entered here or imported from a file. Planning reads this to see what is covered."
      actions={
        <>
          <Button variant="secondary" onClick={() => setPanel("import")}>Import from a file</Button>
          <Button onClick={() => { setEditing(null); setForm(EMPTY); setPanel("form"); }}>Add demand</Button>
        </>
      }
    >
      {error && <p className="error m-0" role="alert">{error}</p>}
      {message && <p className="m-0 text-sm font-semibold text-ok" role="status">{message}</p>}

      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); load(); }}>
        <label className="field">Customer <input type="search" value={filter.customer} onChange={(e) => setFilter({ ...filter, customer: e.target.value })} /></label>
        <label className="field">Status
          <select value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })}>
            <option value="">All</option><option value="OPEN">Open</option><option value="PLANNED">Planned</option><option value="DONE">Done</option><option value="CANCELLED">Cancelled</option>
          </select>
        </label>
        <Button variant="secondary" type="submit" className="mb-[14px]">Filter</Button>
      </form>

      <div className="panel">
        <table aria-label="Demand">
          <thead><tr><th>Number</th><th>Project</th><th>Item</th><th>Customer</th><th>Variant</th><th className="text-right">Quantity</th><th>Due</th><th className="text-right">Priority</th><th>Status</th><th>Source</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="font-semibold">{r.number}</td><td>{r.project ? r.project.number : ""}</td><td>{r.item}</td><td>{r.customer}</td><td>{r.variant}</td><td className="text-right tabular-nums">{r.quantity} {r.uom}</td><td>{r.due_date}</td><td className="text-right">{r.priority}</td>
                <td><Badge size="small" tone={TONE[r.status] || "neutral"}>{r.status ? r.status[0] + r.status.slice(1).toLowerCase() : ""}</Badge></td><td>{r.source}</td>
                <td className="text-right">{r.status === "OPEN" && (<span className="inline-flex gap-2">
                  <Button size="small" variant="secondary" type="button" onClick={() => edit(r)} aria-label={`Edit ${r.number}`}>Edit</Button>
                  <Button size="small" variant="ghost" type="button" onClick={() => cancel(r)} aria-label={`Cancel ${r.number}`}>Cancel</Button>
                </span>)}</td>
              </tr>
            ))}
            {!rows.length ? <tr><td colSpan={11} className="text-muted">No demand yet. Use Add demand, or import a file of orders.</td></tr> : null}
          </tbody>
        </table>
        {paging.total > paging.size && (
          <p className="m-0 mt-3 flex items-center justify-end gap-2 text-sm">
            <Button size="small" variant="ghost" type="button" disabled={paging.page <= 1} onClick={() => load(filter, paging.page - 1)}>Previous page</Button>
            <span>Page {paging.page} of {Math.ceil(paging.total / paging.size)}</span>
            <Button size="small" variant="ghost" type="button" disabled={paging.page >= Math.ceil(paging.total / paging.size)} onClick={() => load(filter, paging.page + 1)}>Next page</Button>
          </p>
        )}
      </div>

      <Drawer open={panel === "form"} onClose={closePanel} title={editing ? `Edit ${editing}` : "Add demand"} className="legacy-surface">
        <form className="flex flex-col" onSubmit={save} aria-label={editing ? `Edit ${editing}` : "Add demand"}>
          {error && <p className="error m-0 mb-2">{error}</p>}
          <label className="field">Item <input value={form.item} onChange={set("item")} /></label>
          <div className="grid grid-cols-2 gap-x-3">
            <label className="field">Quantity <input type="number" value={form.quantity} onChange={set("quantity")} /></label>
            <label className="field">Due date <input type="date" value={form.due_date} onChange={set("due_date")} /></label>
            <label className="field">Priority <input type="number" value={form.priority} onChange={set("priority")} /></label>
            <label className="field">Variant <input value={form.variant} onChange={set("variant")} /></label>
          </div>
          {editing ? null : <ProjectPicker value={form.project_id} initialNumber={projectFromUrl()} onChange={(id) => setForm((f) => ({ ...f, project_id: id }))} onPicked={(p) => { if (p) setForm((f) => (f.customer.trim() ? f : { ...f, customer: p.customer })); }} />}
          <label className="field">Customer name <input value={form.customer} onChange={set("customer")} /></label>
          <label className="field">Notes <input value={form.notes} onChange={set("notes")} /></label>
          <div><Button type="submit">Save demand</Button></div>
        </form>
      </Drawer>

      <Drawer open={panel === "import"} onClose={() => setPanel(null)} title="Import from a file" className="legacy-surface w-[min(640px,100vw)]">
        <section className="flex flex-col gap-3" aria-label="Import from a file">
          <p className="m-0 text-sm text-muted">A CSV or JSON file with item, quantity and due date for each line. Run a dry run first to see what would happen.</p>
          {error && <p className="error m-0">{error}</p>}
          <label className="field">Demand file <input type="file" accept=".csv,.json,text/csv,application/json" onChange={(e) => { setFile(e.target.files?.[0] || null); setResult(null); }} /></label>
          <div className="flex gap-2">
            <Button variant="secondary" type="button" onClick={() => runImport(true)}>Dry run</Button>
            <Button type="button" onClick={() => runImport(false)}>Import</Button>
          </div>
          {result && (<>
            <p className="m-0 text-sm font-semibold">{summary}</p>
            <table aria-label="Import result">
              <thead><tr><th>Row</th><th>Result</th><th>Number</th><th>Reason</th></tr></thead>
              <tbody>{result.rows.map((r) => <tr key={r.row}><td>{r.row}</td><td>{r.status}</td><td>{r.number || ""}</td><td>{r.message || ""}</td></tr>)}</tbody>
            </table>
          </>)}
        </section>
      </Drawer>
    </Page>
  );
}
