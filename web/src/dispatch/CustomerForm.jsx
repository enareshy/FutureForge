import React, { useEffect, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { editableValues, fieldText, formCustomers, valuesToSave } from "./formModel.js";

// The customer's own delivery form for one dispatch list. The layout (which fields, in what order) comes from the registry for the list's customer; the
// data is the dispatch list itself plus what is typed here, so the same record prints as Customer A's form or Customer B's. Choosing another customer shows
// that customer's form on the same record (nothing is saved until the list's customer is switched). A required field left empty is a warning, not a block.

function Value({ field, draft, setDraft, readOnly }) {
  if (!field.editable) {
    const text = fieldText(field);
    return <span className="df-value">{text || <em className="muted">—</em>}</span>;
  }
  const value = draft[field.key] ?? "";
  if (readOnly) return <span className="df-value">{fieldText({ ...field, value: draft[field.key] }) || <em className="muted">—</em>}</span>;
  const common = { id: `df-${field.key}`, value, onChange: (e) => setDraft({ ...draft, [field.key]: e.target.value }) };
  if (field.type === "list" || field.type === "longtext") return <textarea rows={3} {...common} />;
  if (field.type === "number") return <input inputMode="decimal" {...common} />;
  if (field.type === "date") return <input type="date" {...common} />;
  return <input {...common} />;
}

export default function CustomerForm({ number, status, customer, onChanged }) {
  const feedback = useFeedback();
  const [preview, setPreview] = useState("");
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [draft, setDraft] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [nonce, setNonce] = useState(0);
  const open = status === "DRAFT" || status === "READY";

  useEffect(() => {
    let live = true;
    mes
      .dispatchForm(number, preview && preview !== customer ? preview : "")
      .then((data) => {
        if (!live) return;
        setState({ status: "ready", data, error: null });
        setDraft(editableValues(data));
      })
      .catch((e) => live && setState({ status: "error", data: null, error: e }));
    return () => {
      live = false;
    };
  }, [number, customer, preview, nonce]);

  if (state.status === "loading" && !state.data) return <p className="muted" role="status">Loading the form…</p>;
  if (state.status === "error") return <ErrorNotice error={state.error} ctx={{ method: "GET" }} />;
  const d = state.data;
  const customers = formCustomers(d, customer);
  const run = async (fn, message) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      feedback.success(message);
      setNonce((n) => n + 1);
      onChanged?.();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const print = () => {
    document.body.classList.add("df-printing");
    const off = () => {
      document.body.classList.remove("df-printing");
      window.removeEventListener("afterprint", off);
    };
    window.addEventListener("afterprint", off);
    window.print();
  };
  return (
    <section className="df" aria-label="Customer form">
      <div className="row df-head">
        <h4>{d.form.title}</h4>
        <label className="field">
          <span>Show the form of</span>
          <select value={preview || customer} onChange={(e) => setPreview(e.target.value)} aria-label="Show the form of customer">
            {customers.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </label>
        {d.previewing && status === "DRAFT" ? (
          <button type="button" className="btn secondary" disabled={busy} onClick={() => run(() => mes.updateDispatchList(number, { customer: d.previewing }), `This list is now for ${d.previewing}.`)}>
            Switch this list to {d.previewing}
          </button>
        ) : null}
      </div>
      {d.previewing ? <p className="muted">Showing {d.previewing}'s form on this list. The list is still for {customer}.</p> : null}
      <ErrorNotice error={error} ctx={{ method: "PUT" }} onDismiss={() => setError(null)} />
      <article className="df-sheet" aria-label={`${d.form.title} for ${d.list.number}`}>
        <h3>{d.form.title}</h3>
        {d.sections.map((s) => (
          <fieldset key={s.title} className="df-section">
            <legend>{s.title}</legend>
            {s.fields.map((f) => (
              <div key={f.key} className="df-field">
                <label htmlFor={`df-${f.key}`}>
                  {f.label}
                  {f.required ? <abbr title="required"> *</abbr> : null}
                </label>
                <Value field={f} draft={draft} setDraft={setDraft} readOnly={!open} />
              </div>
            ))}
          </fieldset>
        ))}
      </article>
      {d.missing.length ? (
        <p className="sf-out" role="status">
          Still empty: {d.missing.join(", ")}. You can still go on; the customer's form is incomplete.
        </p>
      ) : null}
      <div className="row">
        {open ? (
          <button type="button" className="btn secondary" disabled={busy} onClick={() => run(() => mes.setDispatchFormValues(number, valuesToSave(d, draft)), "Form saved.")}>
            Save the form
          </button>
        ) : null}
        <button type="button" className="btn" onClick={print}>
          Print the form
        </button>
      </div>
    </section>
  );
}
