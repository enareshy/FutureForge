import React, { useCallback, useEffect, useState } from "react";
import { properties } from "../api.js";

// The custom properties of ONE record: the platform team's global ones and the ones this customer's administrator added.
// Nothing shows here for a kind of record with no properties defined.
export default function CustomPropertiesPanel({ kind, recordId, label, onSaved }) {
  const [state, setState] = useState(null);
  const [draft, setDraft] = useState({});
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      const result = await properties.get(kind, recordId);
      setState(result);
      setDraft(Object.fromEntries(result.definitions.map((d) => [d.code, result.values[d.code] ?? ""])));
    } catch (err) {
      setError(err.message);
    }
  }, [kind, recordId]);

  useEffect(() => {
    setSaved(false);
    load();
  }, [load]);

  async function save() {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const result = await properties.set(kind, recordId, draft);
      setState(result);
      setDraft(Object.fromEntries(result.definitions.map((d) => [d.code, result.values[d.code] ?? ""])));
      setSaved(true);
      onSaved?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!state && !error) return null;
  if (state && !state.definitions.length) return null;

  const set = (code, value) => {
    setSaved(false);
    setDraft((current) => ({ ...current, [code]: value }));
  };

  return (
    <div className="panel">
      <h3>Custom properties{label ? ` of ${label}` : ""}</h3>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {state ? (
        <>
          <div className="grid">
            {state.definitions.map((d) => (
              <label className="field" key={d.id}>
                <span>
                  {d.label}
                  {d.required ? " *" : ""}
                  {d.scope === "global" ? "" : " (own)"}
                </span>
                {d.data_type === "list" ? (
                  <select value={draft[d.code] ?? ""} onChange={(e) => set(d.code, e.target.value)}>
                    <option value="" />
                    {d.options.map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : d.data_type === "boolean" ? (
                  <select value={draft[d.code] === "" || draft[d.code] === null ? "" : String(draft[d.code])} onChange={(e) => set(d.code, e.target.value)}>
                    <option value="" />
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                ) : (
                  <input
                    type={d.data_type === "number" ? "number" : d.data_type === "date" ? "date" : "text"}
                    value={draft[d.code] ?? ""}
                    onChange={(e) => set(d.code, e.target.value)}
                  />
                )}
              </label>
            ))}
          </div>
          <div className="actions">
            <button className="btn" disabled={busy} onClick={save}>Save properties</button>
            {saved ? <span className="subtle"> Saved.</span> : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
