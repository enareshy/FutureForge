import React, { useCallback, useEffect, useState } from "react";
import { advancedPlanning } from "../api.js";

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
      await advancedPlanning.saveForecast({ version: form.version.trim(), item: form.item.trim(), period: form.period, quantity: Number(form.quantity), ...(form.variant.trim() ? { variant: form.variant.trim() } : {}) });
      setMessage("Forecast line saved.");
      setForm((f) => ({ ...f, item: "", period: "", quantity: "", variant: "" }));
      await loadVersions();
      if (version) await loadLines(version);
      if (!version && form.version) setVersion(form.version.trim());
    } catch (err) { setError(err.message); }
  }
  const edit = (r) => { setError(""); setMessage(""); setForm({ version: r.version, item: r.item, period: r.period_start, quantity: String(r.quantity), variant: r.variant || "" }); };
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

  return (
    <section>
      <h1 className="m-0 mb-4 text-2xl font-semibold">Forecast</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}

      <div className="panel">
        <label>Version
          <select value={version} onChange={(e) => { setVersion(e.target.value); setForm((f) => ({ ...f, version: e.target.value })); }}>
            {versions.length === 0 && <option value="">(none yet)</option>}
            {versions.map((v) => <option key={v.version} value={v.version}>{v.version}</option>)}
          </select>
        </label>
        <p className="muted">{versions.find((v) => v.version === version) ? `${versions.find((v) => v.version === version).lines} lines, ${versions.find((v) => v.version === version).first_period} to ${versions.find((v) => v.version === version).last_period}` : "Add a line below to start a version."}</p>
      </div>

      {shown.total > shown.size && <p className="muted">{`Showing the first ${shown.size} of ${shown.total} lines. Filter by item to see the rest.`}</p>}
      <table aria-label="Forecast">
        <thead><tr><th>Item</th><th>Name</th><th>Period</th><th>Variant</th><th>Quantity</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{r.item}</td><td>{r.item_name}</td><td>{r.period_start}</td><td>{r.variant}</td><td>{r.quantity}</td>
              <td>
                <button className="btn ghost" type="button" aria-label={`Edit ${r.item} ${r.period_start}`} onClick={() => edit(r)}>Edit</button>{" "}
                <button className="btn ghost" type="button" aria-label={`Delete ${r.item} ${r.period_start}`} onClick={() => remove(r)}>Delete</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <form className="panel" onSubmit={save}>
        <h3>Add or change a line</h3>
        <label>Version name <input value={form.version} onChange={set("version")} /></label>
        <label>Item <input value={form.item} onChange={set("item")} /></label>
        <label>Period <input type="date" value={form.period} onChange={set("period")} /></label>
        <label>Quantity <input type="number" value={form.quantity} onChange={set("quantity")} /></label>
        <label>Variant <input value={form.variant} onChange={set("variant")} /></label>
        <button className="btn" type="submit">Save forecast line</button>
      </form>

      <div className="panel">
        <h3>Import from a file</h3>
        <p className="muted">A CSV or JSON file with item, period (a date in the period) and quantity for each line, into the version chosen above.</p>
        <label>Forecast file <input type="file" accept=".csv,.json,text/csv,application/json" onChange={(e) => { setFile(e.target.files?.[0] || null); setResult(null); }} /></label>
        <button className="btn ghost" type="button" onClick={() => runImport(true)}>Dry run</button>{" "}
        <button className="btn" type="button" onClick={() => runImport(false)}>Import</button>
        {result && (<>
          <p>{summary}</p>
          <table aria-label="Import result">
            <thead><tr><th>Row</th><th>Result</th><th>Reason</th></tr></thead>
            <tbody>{result.rows.map((r) => <tr key={r.row}><td>{r.row}</td><td>{r.status}</td><td>{r.message || ""}</td></tr>)}</tbody>
          </table>
        </>)}
      </div>
    </section>
  );
}
