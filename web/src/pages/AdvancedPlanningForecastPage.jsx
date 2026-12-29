import React, { useCallback, useEffect, useState } from "react";
import { advancedPlanning } from "../api.js";
import { Button, Drawer, Page } from "../ui/index.ts";

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("The file could not be read"));
    reader.readAsText(file);
  });
}

// Forecast: what customers are expected to want, by version, item and period. The planning run uses the version chosen in the settings.
export default function AdvancedPlanningForecastPage() {
  const [versions, setVersions] = useState([]);
  const [version, setVersion] = useState("");
  const [rows, setRows] = useState([]);
  const [shown, setShown] = useState({ total: 0, size: 50 });
  const [form, setForm] = useState({ version: "", item: "", period: "", quantity: "", variant: "" });
  const [file, setFile] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [panel, setPanel] = useState(null); // "form" | "import"

  const loadLines = useCallback((v) => advancedPlanning.forecast(v ? `?version=${encodeURIComponent(v)}` : "").then((d) => { setRows(d.items || []); setShown({ total: d.total || 0, size: d.page_size || 50 }); }).catch((e) => setError(e.message)), []);
  const loadVersions = useCallback(() => advancedPlanning.forecastVersions().then((list) => {
    setVersions(list);
    setVersion((cur) => cur || list[0]?.version || "");
    return list;
  }).catch((e) => setError(e.message)), []);
  useEffect(() => { loadVersions(); }, [loadVersions]);
  useEffect(() => { if (version) { loadLines(version); setForm((f) => ({ ...f, version: f.version || version })); } }, [version, loadLines]);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  async function save(e) {
    e.preventDefault();
    setError(""); setMessage("");
    try {
      await advancedPlanning.saveForecast({ ...(form.version.trim() ? { version: form.version.trim() } : {}), item: form.item.trim(), period: form.period, quantity: Number(form.quantity), ...(form.variant.trim() ? { variant: form.variant.trim() } : {}) });
      setMessage("Forecast line saved.");
      setPanel(null);
      setForm((f) => ({ ...f, item: "", period: "", quantity: "", variant: "" }));
      await loadVersions();
      if (version) await loadLines(version);
      if (!version && form.version) setVersion(form.version.trim());
    } catch (err) { setError(err.message); }
  }
  const edit = (r) => { setError(""); setMessage(""); setPanel("form"); setForm({ version: r.version, item: r.item, period: r.period_start, quantity: String(r.quantity), variant: r.variant || "" }); };
  async function remove(r) {
    setError(""); setMessage("");
    try { await advancedPlanning.deleteForecast(r.id); await loadVersions(); await loadLines(version); } catch (err) { setError(err.message); }
  }

  async function runImport(dry) {
    setError(""); setMessage("");
    if (!file) { setError("Choose a file first"); return; }
    try {
      const text = await readFile(file);
      const format = /\.json$/i.test(file.name) ? "json" : "csv";
      const r = await advancedPlanning.importForecast({ format, text, version: version || form.version.trim(), dry_run: dry });
      setResult(r);
      if (!dry) { await loadVersions(); if (version) await loadLines(version); }
    } catch (err) { setError(err.message); }
  }
  const summary = result && `${result.dry_run ? "Dry run: " : "Imported: "}${result.created} ${result.dry_run ? "would be " : ""}created, ${result.updated} updated, ${result.unchanged} unchanged, ${result.failed} refused`;

  const current = versions.find((v) => v.version === version);

  return (
    <Page
      title="Forecast"
      subtitle="Expected demand by item and period, kept in named versions."
      actions={
        <>
          <Button variant="secondary" onClick={() => setPanel("import")}>Import from a file</Button>
          <Button onClick={() => { setForm((f) => ({ version: f.version || version, item: "", period: "", quantity: "", variant: "" })); setPanel("form"); }}>Add a line</Button>
        </>
      }
    >
      {error && <p className="error m-0" role="alert">{error}</p>}
      {message && <p className="m-0 text-sm font-semibold text-ok" role="status">{message}</p>}

      <div className="flex flex-wrap items-end gap-4">
        <label className="field">Version
          <select value={version} onChange={(e) => { setVersion(e.target.value); setForm((f) => ({ ...f, version: e.target.value })); }}>
            {versions.length === 0 && <option value="">(none yet)</option>}
            {versions.map((v) => <option key={v.version} value={v.version}>{v.version}</option>)}
          </select>
        </label>
        <p className="m-0 mb-[14px] text-sm text-muted">{current ? `${current.lines} lines, ${current.first_period} to ${current.last_period}` : "Use Add a line to start a version."}</p>
      </div>

      {shown.total > shown.size && <p className="m-0 text-sm text-muted">{`Showing the first ${shown.size} of ${shown.total} lines. Filter by item to see the rest.`}</p>}
      <div className="panel">
        <table aria-label="Forecast">
          <thead><tr><th>Item</th><th>Name</th><th>Period</th><th>Variant</th><th className="text-right">Quantity</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="font-semibold">{r.item}</td><td>{r.item_name}</td><td>{r.period_start}</td><td>{r.variant}</td><td className="text-right tabular-nums">{r.quantity}</td>
                <td className="text-right">
                  <span className="inline-flex gap-2">
                    <Button size="small" variant="secondary" type="button" aria-label={`Edit ${r.item} ${r.period_start}`} onClick={() => edit(r)}>Edit</Button>
                    <Button size="small" variant="ghost" type="button" aria-label={`Delete ${r.item} ${r.period_start}`} onClick={() => remove(r)}>Delete</Button>
                  </span>
                </td>
              </tr>
            ))}
            {!rows.length ? <tr><td colSpan={6} className="text-muted">No forecast lines in this version yet.</td></tr> : null}
          </tbody>
        </table>
      </div>

      <Drawer open={panel === "form"} onClose={() => setPanel(null)} title="Add or change a line" className="legacy-surface">
        <form className="flex flex-col" onSubmit={save} aria-label="Add or change a line">
          {error && <p className="error m-0 mb-2">{error}</p>}
          <label className="field">Version name <input value={form.version} onChange={set("version")} /></label>
          <label className="field">Item <input value={form.item} onChange={set("item")} /></label>
          <div className="grid grid-cols-2 gap-x-3">
            <label className="field">Period <input type="date" value={form.period} onChange={set("period")} /></label>
            <label className="field">Quantity <input type="number" value={form.quantity} onChange={set("quantity")} /></label>
          </div>
          <label className="field">Variant <input value={form.variant} onChange={set("variant")} /></label>
          <div><Button type="submit">Save forecast line</Button></div>
        </form>
      </Drawer>

      <Drawer open={panel === "import"} onClose={() => setPanel(null)} title="Import from a file" className="legacy-surface w-[min(640px,100vw)]">
        <section className="flex flex-col gap-3" aria-label="Import from a file">
          <p className="m-0 text-sm text-muted">A CSV or JSON file with item, period (a date in the period) and quantity for each line, into the version chosen on the page.</p>
          {error && <p className="error m-0">{error}</p>}
          <label className="field">Forecast file <input type="file" accept=".csv,.json,text/csv,application/json" onChange={(e) => { setFile(e.target.files?.[0] || null); setResult(null); }} /></label>
          <div className="flex gap-2">
            <Button variant="secondary" type="button" onClick={() => runImport(true)}>Dry run</Button>
            <Button type="button" onClick={() => runImport(false)}>Import</Button>
          </div>
          {result && (<>
            <p className="m-0 text-sm font-semibold">{summary}</p>
            <table aria-label="Import result">
              <thead><tr><th>Row</th><th>Result</th><th>Reason</th></tr></thead>
              <tbody>{result.rows.map((r) => <tr key={r.row}><td>{r.row}</td><td>{r.status}</td><td>{r.message || ""}</td></tr>)}</tbody>
            </table>
          </>)}
        </section>
      </Drawer>
    </Page>
  );
}
