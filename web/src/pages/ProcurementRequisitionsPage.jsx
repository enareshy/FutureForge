import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { procurement } from "../api.js";

// Purchase requisitions: raise one, send it for approval, decide the stage that is waiting for you, copy or keep it as a template,
// and consolidate approved ones into a sourcing event. Statuses and steps are the customer's own (see "Approval setup").
import { formatMoney, toMajor } from "../procurement/currency.js";

const money = formatMoney;
const EMPTY_LINE = { kind: "ITEM", item: "", description: "", quantity: "1", uom: "EA", price: "", currency: "", vendor: "" };
const TABS = [["mine", "My requisitions"], ["all", "All"], ["open", "Open"], ["waiting", "Waiting for me"], ["templates", "Templates"]];
// The "Open" list: the same statuses the home card "Purchase requests open" counts (server/services/personas/cards.ts OPEN_REQUISITIONS).
const OPEN_STATUSES = "SUBMITTED,APPROVED,IN_REVIEW,PENDING";
const DECISION_VERBS = ["approve", "reject", "return"];

const toPayload = (form) => ({
  title: form.title,
  need_by: form.need_by || null,
  cost_centre: form.cost_centre || null,
  project: form.project,
  reason: form.reason,
  source_kind: form.lines.length && form.lines.every((l) => l.kind === "SERVICE") ? "SERVICE" : "MANUAL",
  lines: form.lines.map((l) => ({
    kind: l.kind,
    ...(l.kind === "ITEM" ? { item: l.item } : {}),
    description: l.description,
    quantity: Number(l.quantity),
    uom: l.uom || "EA",
    price: l.price === "" ? 0 : Number(l.price),
    ...(l.currency ? { currency: l.currency.toUpperCase() } : {}),
    ...(l.vendor ? { suggested_vendor: l.vendor } : {}),
  })),
});

const fromView = (view) => ({
  title: view.title,
  need_by: view.need_by || "",
  cost_centre: view.cost_centre?.code || "",
  project: view.project || "",
  reason: view.reason || "",
  lines: (view.lines || []).map((l) => ({ kind: l.kind, item: l.item_number || "", description: l.description, quantity: String(l.quantity), uom: l.uom, price: String(toMajor(l.price_minor, l.currency)), currency: l.currency, vendor: l.vendor_code || "" })),
});

export default function ProcurementRequisitionsPage() {
  // ?filter= opens one list directly (the home card links to ?filter=open)
  const [params] = useSearchParams();
  const [tab, setTab] = useState(() => (TABS.some(([k]) => k === params.get("filter")) ? params.get("filter") : "mine"));
  const [items, setItems] = useState([]);
  const [centres, setCentres] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [form, setForm] = useState(null);
  const [reason, setReason] = useState("");
  const [checked, setChecked] = useState([]);
  const [attachment, setAttachment] = useState({ title: "", file_reference: "" });
  const [workOrder, setWorkOrder] = useState("");
  const [catalogue, setCatalogue] = useState({ q: "", items: null });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    try {
      if (tab === "waiting") setItems((await procurement.requisitionApprovals()).items || []);
      else setItems((await procurement.requisitions(tab === "mine" ? "?mine=1" : tab === "templates" ? "?templates=1" : tab === "open" ? `?status=${OPEN_STATUSES}` : "")).items || []);
    } catch (err) {
      setError(err.message);
    }
  }, [tab]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { procurement.costCentres().then((r) => setCentres(r.items || [])).catch(() => {}); }, []);

  const open = useCallback(async (ref) => {
    setSelected(ref);
    setForm(null);
    setReason("");
    try {
      setDetail(await procurement.requisition(ref));
    } catch (err) {
      setError(err.message);
    }
  }, []);

  async function run(action, done = "") {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await action();
      if (done) setMessage(done);
      await loadList();
      return result;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const field = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));
  const line = (i, name) => (e) => setForm((f) => ({ ...f, lines: f.lines.map((l, n) => (n === i ? { ...l, [name]: e.target.value } : l)) }));

  async function save() {
    const result = await run(() => (form.ref ? procurement.updateRequisition(form.ref, toPayload(form)) : procurement.createRequisition(toPayload(form))), "Saved");
    if (result) {
      setForm(null);
      setDetail(result);
      setSelected(result.number);
    }
  }

  async function decide(decision) {
    const result = await run(() => procurement.decideRequisition(detail.number, { decision, reason }), `Requisition ${decision === "approve" ? "approved at this stage" : decision === "reject" ? "rejected" : "returned"}`);
    if (result) {
      setDetail(result);
      setReason("");
    }
  }

  async function takeStep(code) {
    const result = await run(() => procurement.requisitionStep(detail.number, code, { reason }), "Done");
    if (result) {
      setDetail(result);
      setReason("");
    }
  }

  async function searchCatalogue() {
    try {
      setCatalogue((c) => ({ ...c, items: null }));
      const r = await procurement.catalogue(`?q=${encodeURIComponent(catalogue.q)}`);
      setCatalogue((c) => ({ ...c, items: r.items || [] }));
    } catch (err) {
      setError(err.message);
    }
  }
  const fromCatalogue = (c) => setForm((f) => ({ ...f, lines: [...f.lines.filter((l) => l.item || l.description), { kind: "ITEM", item: c.item_number, description: "", quantity: String(c.min_quantity || 1), uom: c.uom, price: String(c.unit_price), currency: c.currency, vendor: c.vendor }] }));

  const toggle = (number) => setChecked((c) => (c.includes(number) ? c.filter((n) => n !== number) : [...c, number]));
  const consolidatable = items.filter((r) => checked.includes(r.number) && r.status_kind === "approved");

  return (
    <section>
      <h2>Requisitions</h2>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {message ? <p className="notice">{message}</p> : null}

      <div className="tabs" role="tablist">
        {TABS.map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "btn" : "btn ghost"} onClick={() => setTab(key)}>{label}</button>
        ))}
        <button className="btn" onClick={() => { setForm({ title: "", need_by: "", cost_centre: "", project: "", reason: "", lines: [{ ...EMPTY_LINE }] }); setDetail(null); }}>New requisition</button>
      </div>

      <div className="panel">
        <table>
          <thead><tr><th></th><th>Number</th><th>Title</th><th>Status</th><th>Value</th><th>Need by</th><th>{tab === "waiting" ? "Waiting stage" : "Notes"}</th></tr></thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                <td><input type="checkbox" aria-label={`Select ${r.number}`} checked={checked.includes(r.number)} onChange={() => toggle(r.number)} /></td>
                <td><button className="link" onClick={() => open(r.number)}>{r.number}</button></td>
                <td>{r.title}</td>
                <td>{r.status_label || r.status}</td>
                <td>{money(r.total_minor, r.currency)}</td>
                <td>{r.need_by || ""}</td>
                <td>{tab === "waiting" ? `${r.stage?.label || ""}${r.on_behalf_of ? " (as deputy)" : ""}` : r.warnings?.length ? `${r.warnings.length} warning${r.warnings.length === 1 ? "" : "s"}` : ""}</td>
              </tr>
            ))}
            {!items.length ? <tr><td colSpan="7">Nothing here yet.</td></tr> : null}
          </tbody>
        </table>
        {consolidatable.length ? (
          <button className="btn" disabled={busy} onClick={() => run(async () => { const r = await procurement.consolidateRequisitions({ requisitions: consolidatable.map((c) => c.number) }); setChecked([]); setMessage(`Sourcing event ${r.event.number} created`); }, "")}>
            Consolidate {consolidatable.length} into a sourcing event
          </button>
        ) : null}
      </div>

      <div className="panel">
        <h3>From a work-order shortage</h3>
        <div className="grid">
          <label className="field"><span>Work order number</span><input value={workOrder} onChange={(e) => setWorkOrder(e.target.value)} /></label>
        </div>
        <button className="btn" disabled={busy || !workOrder} onClick={async () => { const r = await run(() => procurement.requisitionsFromShortages({ work_order: workOrder }), "Draft requisition created from the shortage"); if (r) { setWorkOrder(""); open(r.requisition.number); } }}>Create requisition from shortage</button>
      </div>

      {form ? (
        <div className="panel">
          <h3>{form.ref ? `Edit ${form.ref}` : "New requisition"}</h3>
          <div className="grid">
            <label className="field"><span>Title</span><input value={form.title} onChange={field("title")} /></label>
            <label className="field"><span>Need by</span><input type="date" value={form.need_by} onChange={field("need_by")} /></label>
            <label className="field">
              <span>Cost centre</span>
              <select value={form.cost_centre} onChange={field("cost_centre")}>
                <option value="">None</option>
                {centres.map((c) => <option key={c.id} value={c.code}>{c.code} {c.name}</option>)}
              </select>
            </label>
            <label className="field"><span>Project</span><input value={form.project} onChange={field("project")} /></label>
            <label className="field"><span>Why it is needed</span><input value={form.reason} onChange={field("reason")} /></label>
          </div>
          <table>
            <thead><tr><th>Kind</th><th>Item or description</th><th>Quantity</th><th>Unit</th><th>Unit price</th><th>Currency</th><th></th></tr></thead>
            <tbody>
              {form.lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    <select aria-label={`Line ${i + 1} kind`} value={l.kind} onChange={line(i, "kind")}><option value="ITEM">Item</option><option value="SERVICE">Service</option></select>
                  </td>
                  <td>
                    {l.kind === "ITEM"
                      ? <input aria-label={`Line ${i + 1} item`} placeholder="Item number" value={l.item} onChange={line(i, "item")} />
                      : <input aria-label={`Line ${i + 1} description`} placeholder="What is needed" value={l.description} onChange={line(i, "description")} />}
                  </td>
                  <td><input aria-label={`Line ${i + 1} quantity`} type="number" value={l.quantity} onChange={line(i, "quantity")} /></td>
                  <td><input aria-label={`Line ${i + 1} unit`} value={l.uom} onChange={line(i, "uom")} /></td>
                  <td><input aria-label={`Line ${i + 1} price`} type="number" step="0.01" value={l.price} onChange={line(i, "price")} /></td>
                  <td><input aria-label={`Line ${i + 1} currency`} placeholder="default" value={l.currency} onChange={line(i, "currency")} /></td>
                  <td><button className="btn ghost" onClick={() => setForm((f) => ({ ...f, lines: f.lines.filter((_, n) => n !== i) }))}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <button className="btn ghost" onClick={() => setForm((f) => ({ ...f, lines: [...f.lines, { ...EMPTY_LINE }] }))}>Add line</button>
          <div className="panel">
            <h4>Pick from the catalogue</h4>
            <label className="field"><span>Search the catalogue</span><input value={catalogue.q} onChange={(e) => setCatalogue({ ...catalogue, q: e.target.value })} /></label>
            <button className="btn ghost" onClick={searchCatalogue}>Search</button>
            {catalogue.items ? (
              <ul aria-label="Catalogue results">
                {catalogue.items.map((c) => (
                  <li key={`${c.agreement}-${c.item_number}`}>{c.item_number} from {c.vendor} at {c.unit_price} {c.currency} (contract {c.agreement}){" "}
                    <button type="button" className="btn ghost" onClick={() => fromCatalogue(c)}>Add {c.item_number} from {c.vendor}</button>
                  </li>
                ))}
                {!catalogue.items.length ? <li className="muted">Nothing in the catalogue matches.</li> : null}
              </ul>
            ) : null}
          </div>
          <button className="btn" disabled={busy || !form.title} onClick={save}>Save requisition</button>
          <button className="btn ghost" onClick={() => setForm(null)}>Cancel</button>
        </div>
      ) : null}

      {detail && !form ? (
        <div className="panel" aria-label={`Requisition ${detail.number}`}>
          <h3>{detail.number}: {detail.title}</h3>
          <p>
            <strong>{detail.status_label || detail.status}</strong> · {money(detail.total_minor, detail.currency)}
            {detail.cost_centre ? ` · cost centre ${detail.cost_centre.code}` : ""}{detail.need_by ? ` · need by ${detail.need_by}` : ""}
            {detail.consolidated_into ? ` · sourced in ${detail.consolidated_into}` : ""}
          </p>
          {detail.warnings?.length ? <ul aria-label="Warnings" className="warn">{detail.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : null}

          <table>
            <thead><tr><th>#</th><th>Item or service</th><th>Quantity</th><th>Unit price</th><th>Line total</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.id}><td>{l.line_no}</td><td>{l.item_number || l.description}{l.vendor_code ? ` (suggested ${l.vendor_code})` : ""}</td><td>{l.quantity} {l.uom}</td><td>{money(l.price_minor, l.currency)}</td><td>{money(l.line_total_minor, l.currency)}</td></tr>
              ))}
            </tbody>
          </table>

          {detail.stages.length ? (
            <div>
              <h4>Approval stages</h4>
              <ol aria-label="Approval stages">
                {detail.stages.map((s) => <li key={s.id}>Round {s.round}, {s.label} ({s.role}): <strong>{s.state}</strong>{s.reason ? ` (${s.reason})` : ""}</li>)}
              </ol>
            </div>
          ) : null}

          {detail.my_stage?.can_decide ? (
            <div className="panel">
              <h4>Your decision: {detail.my_stage.label}</h4>
              <label className="field"><span>Reason (needed to reject or return)</span><input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
              <button className="btn" disabled={busy} onClick={() => decide("approve")}>Approve</button>
              <button className="btn ghost" disabled={busy} onClick={() => decide("return")}>Return for changes</button>
              <button className="btn ghost" disabled={busy} onClick={() => decide("reject")}>Reject</button>
            </div>
          ) : null}

          <div>
            {(detail.steps || []).filter((s) => !DECISION_VERBS.includes(s.verb)).map((s) => (
              <button key={s.code} className="btn" disabled={busy} onClick={() => takeStep(s.code)}>{s.label}</button>
            ))}
            {detail.editable ? <button className="btn ghost" onClick={() => setForm({ ...fromView(detail), ref: detail.number })}>Edit</button> : null}
            <button className="btn ghost" disabled={busy} onClick={async () => { const r = await run(() => procurement.copyRequisition(detail.number), "Copied into a new draft"); if (r) open(r.number); }}>Copy</button>
            <button className="btn ghost" disabled={busy} onClick={() => run(() => procurement.saveRequisitionTemplate(detail.number, { name: detail.title }), "Saved as a template")}>Save as template</button>
          </div>
          {(detail.steps || []).some((s) => s.requires_reason) ? <label className="field"><span>Reason for the step (when it asks for one)</span><input value={reason} onChange={(e) => setReason(e.target.value)} /></label> : null}

          <h4>Attachments</h4>
          <ul>{detail.attachments.map((a) => <li key={a.id}>{a.title || a.file_reference} <span className="mono">{a.file_reference}</span> <button className="btn ghost" onClick={async () => { const r = await run(() => procurement.removeRequisitionAttachment(detail.number, a.id)); if (r) open(detail.number); }}>Remove</button></li>)}</ul>
          <div className="grid">
            <label className="field"><span>Attachment title</span><input value={attachment.title} onChange={(e) => setAttachment({ ...attachment, title: e.target.value })} /></label>
            <label className="field"><span>File reference</span><input value={attachment.file_reference} onChange={(e) => setAttachment({ ...attachment, file_reference: e.target.value })} /></label>
          </div>
          <button className="btn ghost" disabled={busy || !attachment.file_reference} onClick={async () => { const r = await run(() => procurement.addRequisitionAttachment(detail.number, attachment), "Attached"); if (r) { setAttachment({ title: "", file_reference: "" }); open(detail.number); } }}>Add attachment</button>

          <h4>History</h4>
          <ul aria-label="History">{detail.history.map((h) => <li key={h.id}>{h.at} {h.actor || "system"}: {h.action.toLowerCase().replace(/_/g, " ")}{h.details?.reason ? ` (${h.details.reason})` : ""}</li>)}</ul>
        </div>
      ) : null}
      {selected && !detail && !form ? <p>Loading...</p> : null}
    </section>
  );
}
