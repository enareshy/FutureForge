import React, { useEffect, useMemo, useState } from "react";
import { registry } from "../api.js";

// Minimal admin screen for the customer's own types, fields and lifecycles (data model phase 1, step 8).
// Everything goes through the registry's sandbox: change in the sandbox, validate, publish as the next version, or roll
// back to the version it replaced. Nothing here changes core definitions; they are shown for context only.

const BLANK_JSON = JSON.stringify({ kind: "lifecycle", key: "", name: "", parent_key: null, body: {} }, null, 2);

export default function RegistryAdminPage() {
  const [ov, setOv] = useState(null);
  const [types, setTypes] = useState([]);
  const [own, setOwn] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [problems, setProblems] = useState([]);
  const [warnings, setWarnings] = useState([]); // allowed, but worth a second look: they never stop a publish
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState("");
  const [rename, setRename] = useState({ type: "", label: "" });
  const [hide, setHide] = useState({ type: "", attribute: "" });
  const [field, setField] = useState({ type: "", key: "", name: "" });
  const [json, setJson] = useState(BLANK_JSON);

  async function load() {
    setError("");
    try {
      const o = await registry.overview();
      setOv(o);
      if (o.has_namespace) {
        const [t, d] = await Promise.all([registry.types(), registry.definitions()]);
        setTypes(t.items || []);
        setOwn(d.items || []);
      }
    } catch (err) {
      setError(err.message);
    }
  }
  useEffect(() => { load(); }, []);

  async function act(fn, done) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await fn();
      if (done) setNotice(typeof done === "function" ? done(res) : done);
      await load();
      return res;
    } catch (err) {
      setError(err.message);
      const list = err.details?.problems;
      if (Array.isArray(list)) setProblems(list);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const typeKeys = useMemo(() => types.map((t) => t.key), [types]);
  const attrsOf = (key) => types.find((t) => t.key === key)?.attributes || [];
  const sandbox = Boolean(ov?.sandbox_open);
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");

  const save = (kind, key, def, done) => act(() => registry.saveDefinition(kind, key, def), done);

  if (!ov) return error ? <div className="error">{error}</div> : <p className="mono" style={{ padding: 24 }}>Loading registry…</p>;

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Admin</div>
          <h1>Types &amp; lifecycles</h1>
          <p className="muted">
            What this customer calls things, which fields it adds or hides, and its own statuses. Work in a sandbox, then publish.
            Core logic reads status categories only, so your own status names are safe to change.
          </p>
        </div>
      </div>
      {error ? <div className="error" role="alert">{error}</div> : null}
      {notice ? <div className="notice" role="status">{notice}</div> : null}

      <section className="card">
        <h2>Version</h2>
        {!ov.has_namespace ? (
          <>
            <p>This customer has no registry of its own yet.</p>
            <button disabled={busy} onClick={() => act(() => registry.createNamespace({}), "Registry created.")}>Create registry</button>
          </>
        ) : (
          <>
            <p>
              <span className="mono">{ov.namespace}</span> — live version <strong data-testid="version">{ov.current_version}</strong>
              {sandbox ? <span className="badge"> sandbox open</span> : <span className="muted"> no sandbox open</span>}
            </p>
            <div className="row">
              {!sandbox ? (
                <button disabled={busy} onClick={() => act(() => registry.openSandbox(), "Sandbox opened: changes stay private until you publish.")}>Open sandbox</button>
              ) : (
                <>
                  <button disabled={busy} onClick={() => act(async () => { const r = await registry.validate(); setProblems(r.problems || []); setWarnings(r.warnings || []); return r; }, (r) => (r.ok ? "The sandbox is valid." : `${r.problems.length} problem(s) to fix.`))}>Validate</button>
                  <input aria-label="Publish notes" placeholder="What changed (optional)" value={notes} onChange={(e) => setNotes(e.target.value)} />
                  <button disabled={busy} onClick={() => act(() => registry.publish(notes), (r) => `Published version ${r.version}.${r.warnings?.length ? ` With ${r.warnings.length} warning(s).` : ""}`).then((r) => { if (r) { setNotes(""); setProblems([]); setWarnings(r.warnings || []); } })}>Publish</button>
                  <button disabled={busy} onClick={() => act(() => registry.discardSandbox(), "Sandbox discarded.").then((r) => { if (r) { setProblems([]); setWarnings([]); } })}>Discard sandbox</button>
                </>
              )}
              <button disabled={busy || sandbox || ov.current_version === 0} onClick={() => act(() => registry.rollback(), (r) => `Rolled back: version ${r.version} is live.`)}>Roll back</button>
            </div>
            {problems.length ? (
              <ul aria-label="Problems">
                {problems.map((p, i) => <li key={i} className="error">{p.kind} {p.key}: {p.message}</li>)}
              </ul>
            ) : null}
            {warnings.length ? (
              <ul aria-label="Warnings">
                {warnings.map((w, i) => <li key={i} className="warn-text">{w.message}</li>)}
              </ul>
            ) : null}
            {ov.index_limit ? <p className="muted">Fields flagged heavy get an index up to {ov.index_limit.limit} per customer ({ov.index_limit.source === "plan" ? "your plan" : `size class ${ov.index_limit.size_class}`}).</p> : null}
            {ov.versions.length ? (
              <table>
                <thead><tr><th>Version</th><th>Replaced</th><th>By</th><th>Notes</th><th>Warnings</th></tr></thead>
                <tbody>
                  {ov.versions.map((v) => (
                    <tr key={v.version}><td>{v.version}</td><td>{v.based_on || "-"}</td><td>{v.published_by}</td><td>{v.notes}</td><td>{(v.warnings || []).length || "-"}</td></tr>
                  ))}
                </tbody>
              </table>
            ) : null}
          </>
        )}
      </section>

      {ov.has_namespace ? (
        <>
          <section className="card">
            <h2>Types as your users see them</h2>
            <table aria-label="Types">
              <thead><tr><th>Type</th><th>Shown as</th><th>Lifecycle</th><th>Fields</th></tr></thead>
              <tbody>
                {types.map((t) => (
                  <tr key={t.key}>
                    <td className="mono">{t.key}</td>
                    <td>{t.label}</td>
                    <td className="mono">{t.lifecycle || "-"}</td>
                    <td>
                      {t.attributes.map((a) => (
                        <span key={a.key} className="mono" style={{ marginRight: 8, opacity: a.hidden ? 0.5 : 1, textDecoration: a.hidden ? "line-through" : "none" }}>
                          {a.label}{a.required ? "*" : ""}
                        </span>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="card">
            <h2>Change in the sandbox</h2>
            {!sandbox ? <p className="muted">Open a sandbox to make changes.</p> : null}
            <fieldset disabled={!sandbox || busy}>
              <legend>Rename a type</legend>
              <select aria-label="Type to rename" value={rename.type} onChange={(e) => setRename({ ...rename, type: e.target.value })}>
                <option value="">Choose a type…</option>
                {typeKeys.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
              <input aria-label="New name" placeholder="e.g. Part" value={rename.label} onChange={(e) => setRename({ ...rename, label: e.target.value })} />
              <button
                disabled={!rename.type || !rename.label.trim()}
                onClick={() => save("overlay", `label_${slug(rename.type)}`, { name: `What we call ${rename.type}`, body: { target_type: rename.type, type_label: rename.label.trim(), add_attributes: [], hide: [], rename: {} } }, `${rename.type} will be shown as ${rename.label.trim()} once published.`)}
              >
                Rename
              </button>
            </fieldset>

            <fieldset disabled={!sandbox || busy}>
              <legend>Hide a field</legend>
              <select aria-label="Type with the field" value={hide.type} onChange={(e) => setHide({ type: e.target.value, attribute: "" })}>
                <option value="">Choose a type…</option>
                {typeKeys.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
              <select aria-label="Field to hide" value={hide.attribute} onChange={(e) => setHide({ ...hide, attribute: e.target.value })}>
                <option value="">Choose a field…</option>
                {attrsOf(hide.type).filter((a) => !a.hidden).map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
              </select>
              <button
                disabled={!hide.type || !hide.attribute}
                onClick={() => save("overlay", `hide_${slug(hide.type)}_${slug(hide.attribute)}`, { name: `Hide ${hide.attribute} on ${hide.type}`, body: { target_type: hide.type, add_attributes: [], hide: [hide.attribute], rename: {} } }, "The field is hidden once published. Data already saved in it is kept.")}
              >
                Hide
              </button>
            </fieldset>

            <fieldset disabled={!sandbox || busy}>
              <legend>Add a text field</legend>
              <select aria-label="Type to add the field to" value={field.type} onChange={(e) => setField({ ...field, type: e.target.value })}>
                <option value="">Choose a type…</option>
                {typeKeys.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
              <input aria-label="Field name" placeholder="e.g. Tolerance class" value={field.name} onChange={(e) => setField({ ...field, name: e.target.value, key: slug(e.target.value) })} />
              <button
                disabled={!field.type || !field.key}
                onClick={async () => {
                  const r1 = await save("attribute", field.key, { name: field.name.trim(), body: { data_type: "string" } });
                  if (r1) await save("overlay", `add_${slug(field.type)}_${field.key}`, { name: `Add ${field.name.trim()} to ${field.type}`, body: { target_type: field.type, add_attributes: [field.key], hide: [], rename: {} } }, `${field.name.trim()} is added to ${field.type} once published.`);
                }}
              >
                Add field
              </button>
            </fieldset>

            <fieldset disabled={!sandbox || busy}>
              <legend>Any definition (types, lifecycles, value lists…)</legend>
              <textarea aria-label="Definition JSON" rows={10} style={{ width: "100%", fontFamily: "monospace" }} value={json} onChange={(e) => setJson(e.target.value)} />
              <button
                onClick={() => {
                  try {
                    const d = JSON.parse(json);
                    save(d.kind, d.key, { name: d.name, parent_key: d.parent_key ?? null, body: d.body ?? {} }, `${d.kind} ${d.key} saved in the sandbox.`);
                  } catch (err) {
                    setError(`That is not valid JSON: ${err.message}`);
                  }
                }}
              >
                Save definition
              </button>
            </fieldset>
          </section>

          <section className="card">
            <h2>{sandbox ? "Your definitions (sandbox)" : "Your definitions (live)"}</h2>
            {own.length === 0 ? <p className="muted">None yet.</p> : (
              <table aria-label="Own definitions">
                <thead><tr><th>Kind</th><th>Key</th><th>Name</th><th /></tr></thead>
                <tbody>
                  {own.map((d) => (
                    <tr key={`${d.kind}/${d.key}`}>
                      <td>{d.kind}</td><td className="mono">{d.key}</td><td>{d.name}</td>
                      <td>
                        <button onClick={() => setJson(JSON.stringify({ kind: d.kind, key: d.key, name: d.name, parent_key: d.parent_key, body: d.body }, null, 2))}>Edit</button>
                        {sandbox ? <button disabled={busy} onClick={() => act(() => registry.removeDefinition(d.kind, d.key), `${d.key} removed from the sandbox.`)}>Remove</button> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      ) : null}
    </>
  );
}
