import React, { useCallback, useEffect, useRef, useState } from "react";
import { manufacturingQuality as mq } from "../api.js";
import { DataState } from "../components/states/States.jsx";
import InspectionTransitionDialog from "../components/InspectionTransitionDialog.jsx";
import { formatError } from "../errors.js";
import { MAX_TEXT, fieldEditable, isEditableStatus, offeredActions, parseCount, validateCounts } from "../mfq/inspectionModel.js";

// The Inspections tab of the Manufacturing & Quality page (INC-21 stage 6): list, create, detail with history,
// routine editing and the lifecycle actions. It only consumes the existing APIs. The server is the authority for
// permission, organization scope, lifecycle and concurrency; this panel shows its answers and never decides for it.

const PAGE_SIZE = 20;
const INSPECTION_TYPES = ["INCOMING", "IN_PROCESS", "FINAL", "AUDIT", "SUPPLIER", "PERIODIC"];
const INSPECTION_STATUSES = ["PLANNED", "IN_PROGRESS", "PASSED", "FAILED", "WAIVED", "CANCELLED"];
const EMPTY_CREATE = { code: "", title: "", inspection_type: "FINAL", requirement_text: "", characteristic_ref: "", product_object_id: "", organization_id: "", sample_size: "", passed_count: "", failed_count: "" };

const fmt = (value) => (value === null || value === undefined || value === "" ? "–" : value);
const toneOf = (status) => (["PASSED", "WAIVED"].includes(status) ? "ok" : status === "FAILED" ? "danger" : ["PLANNED", "IN_PROGRESS"].includes(status) ? "warn" : undefined);
function Badge({ children, tone }) {
  return <span className={`badge${tone ? ` ${tone}` : ""}`}>{children}</span>;
}
const when = (value) => (value ? String(value).replace("T", " ").slice(0, 19) : "–");

function editFormOf(record) {
  return {
    title: record.title || "",
    inspection_type: record.inspection_type || "FINAL",
    requirement_text: record.requirement_text || "",
    characteristic_ref: record.characteristic_ref || "",
    product_object_id: record.product_object_id == null ? "" : String(record.product_object_id),
    quality_issue_id: record.quality_issue_id == null ? "" : String(record.quality_issue_id),
    sample_size: record.sample_size == null ? "" : String(record.sample_size),
    passed_count: record.passed_count == null ? "" : String(record.passed_count),
    failed_count: record.failed_count == null ? "" : String(record.failed_count),
  };
}

export default function InspectionsPanel({ meta, productOptions = [], onChanged }) {
  const types = meta?.inspection_types || INSPECTION_TYPES;
  const statuses = meta?.inspection_statuses || INSPECTION_STATUSES;

  const [list, setList] = useState({ items: [], total: 0, page: 1 });
  const [filter, setFilter] = useState({ status: "", type: "" });
  const [listState, setListState] = useState({ loading: true, error: null });
  const [form, setForm] = useState(EMPTY_CREATE);
  const [selected, setSelected] = useState(null);
  const [edit, setEdit] = useState(null);
  const [history, setHistory] = useState({ items: [], loading: false, error: null });
  const [issue, setIssue] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState({ kind: "", text: "" }); // kind: "error" | "notice" | "conflict"
  const lock = useRef(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const product = (id) => {
    const found = productOptions.find((p) => Number(p.id) === Number(id));
    return found ? `${found.code} — ${found.name}` : id == null ? "–" : `Product #${id}`;
  };
  const fail = (err, method = "POST") => setMessage({ kind: err?.status === 409 ? "conflict" : "error", text: formatError(err, { method }) });
  const ok = (text) => setMessage({ kind: "notice", text });

  const loadList = useCallback(async (page = 1, f = filter) => {
    setListState((s) => ({ ...s, loading: true, error: null }));
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (f.status) params.set("status", f.status);
    if (f.type) params.set("inspection_type", f.type);
    try {
      const res = await mq.inspections(`?${params.toString()}`);
      if (!alive.current) return;
      setList({ items: res?.items || [], total: Number(res?.total ?? (res?.items || []).length), page: Number(res?.page || page) });
      setListState({ loading: false, error: null });
    } catch (error) {
      if (alive.current) setListState({ loading: false, error });
    }
  }, [filter]);

  useEffect(() => {
    loadList(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadHistory(ref) {
    setHistory((h) => ({ ...h, loading: true, error: null }));
    try {
      const res = await mq.inspectionHistory(ref);
      if (alive.current) setHistory({ items: res?.items || [], loading: false, error: null });
    } catch (error) {
      if (alive.current) setHistory({ items: [], loading: false, error });
    }
  }

  async function loadIssue(record) {
    setIssue(null);
    if (record.quality_issue_id == null) return;
    try {
      const found = await mq.issue(record.quality_issue_id);
      if (alive.current) setIssue(found);
    } catch {
      /* the issue may be outside what this user can read; the id is still shown */
    }
  }

  function show(record) {
    setSelected(record);
    setEdit(editFormOf(record));
    loadHistory(record.inspection_ref);
    loadIssue(record);
  }

  async function open(ref, { keepMessage = false } = {}) {
    if (!keepMessage) setMessage({ kind: "", text: "" });
    try {
      show(await mq.inspection(ref));
    } catch (err) {
      fail(err, "GET");
    }
  }

  const refreshAfterChange = async (ref) => {
    await Promise.all([loadList(list.page), loadHistory(ref)]);
    onChanged?.();
  };

  // ── create ───────────────────────────────────────────────────────────────
  const setCreate = (event) => setForm({ ...form, [event.target.name]: event.target.value });
  const createProblems = [
    ...(form.title.trim() ? [] : ["A title is required."]),
    ...(form.organization_id.trim() && !/^\d+$/.test(form.organization_id.trim()) ? ["Organization must be an id (a whole number), or empty for the tenant root."] : []),
    ...validateCounts(form),
  ];

  async function create(event) {
    event.preventDefault();
    if (lock.current || createProblems.length) return;
    lock.current = true;
    setBusy(true);
    setMessage({ kind: "", text: "" });
    // Only fields the server accepts from a caller. No status, inspector, completion time, audit identity or version.
    const body = { title: form.title.trim(), inspection_type: form.inspection_type };
    if (form.code.trim()) body.code = form.code.trim();
    if (form.requirement_text.trim()) body.requirement_text = form.requirement_text.trim();
    if (form.characteristic_ref.trim()) body.characteristic_ref = form.characteristic_ref.trim();
    if (form.product_object_id) body.product_object_id = Number(form.product_object_id);
    if (form.organization_id.trim()) body.organization_id = Number(form.organization_id.trim());
    for (const key of ["sample_size", "passed_count", "failed_count"]) if (parseCount(form[key]) !== null) body[key] = parseCount(form[key]);
    try {
      const created = await mq.createInspection(body);
      setForm(EMPTY_CREATE);
      ok(`Inspection ${created.code} created as ${created.status}.`);
      // The create response has no action list; the detail does, computed for this user at the inspection's organization.
      await open(created.inspection_ref, { keepMessage: true });
      await loadList(1);
      onChanged?.();
    } catch (err) {
      fail(err);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  // ── routine edit ─────────────────────────────────────────────────────────
  const setEditField = (event) => setEdit({ ...edit, [event.target.name]: event.target.value });
  function changes() {
    const body = {};
    if (!selected || !edit) return body;
    const before = editFormOf(selected);
    for (const key of Object.keys(edit)) {
      if (!fieldEditable(selected.status, key) || edit[key] === before[key]) continue;
      if (["sample_size", "passed_count", "failed_count"].includes(key)) body[key] = parseCount(edit[key]);
      else if (["product_object_id", "quality_issue_id"].includes(key)) body[key] = edit[key] === "" ? null : Number(edit[key]);
      else body[key] = edit[key].trim();
    }
    return body;
  }
  const editProblems = selected && edit && isEditableStatus(selected.status)
    ? [
        ...(fieldEditable(selected.status, "title") && !edit.title.trim() ? ["A title is required."] : []),
        ...(["quality_issue_id", "product_object_id"].filter((k) => edit[k] !== "" && !/^\d+$/.test(edit[k])).map((k) => `${k === "quality_issue_id" ? "Linked issue" : "Product"} must be an id.`)),
        ...validateCounts(edit),
      ]
    : [];

  async function save() {
    if (lock.current || !selected || editProblems.length) return;
    const body = changes();
    if (!Object.keys(body).length) return ok("Nothing to save: no field was changed.");
    lock.current = true;
    setBusy(true);
    setMessage({ kind: "", text: "" });
    try {
      const updated = await mq.updateInspection(selected.inspection_ref, { version: selected.version, ...body });
      // A routine edit does not return the lifecycle list; keep the one we had so the actions stay accurate.
      show({ ...updated, ...(Array.isArray(selected.allowed_transitions) ? { allowed_transitions: selected.allowed_transitions } : {}) });
      ok(`Inspection ${updated.code} saved.`);
      await loadList(list.page);
    } catch (err) {
      fail(err, "PUT");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────
  async function performTransition(action, values) {
    const updated = await mq.transitionInspection(selected.inspection_ref, { action, version: selected.version, ...values });
    setDialog(null);
    show(updated);
    ok(`Inspection ${updated.code} is now ${updated.status}.`);
    await refreshAfterChange(updated.inspection_ref);
    return updated;
  }

  async function startNow(info) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage({ kind: "", text: "" });
    try {
      await performTransition(info.action, {});
    } catch (err) {
      fail(err);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const chooseAction = (info) => (info.action === "start" ? startNow(info) : setDialog(info));
  const { actions, source } = offeredActions(selected);
  const pages = Math.max(1, Math.ceil(list.total / PAGE_SIZE));
  const editable = selected && isEditableStatus(selected.status);
  const canReopen = actions.some((a) => a.action === "reopen");
  const readOnlyNote = !selected || editable ? "" : ["PASSED", "FAILED"].includes(selected.status)
    ? `This inspection is ${selected.status} and cannot be edited.${canReopen ? " Reopen it to correct the result." : ""}`
    : `This inspection is ${selected.status} and is final: it cannot be edited or changed again.`;
  const isFiltered = Boolean(filter.status || filter.type);

  const field = (name, label, props = {}) => (
    <label className="field" key={name}>
      <span>{label}</span>
      <input name={name} value={edit[name]} onChange={setEditField} disabled={busy || !fieldEditable(selected.status, name)} {...props} />
    </label>
  );

  return (
    <>
      {message.text ? (
        <div className={message.kind === "notice" ? "notice" : "error"} role={message.kind === "notice" ? "status" : "alert"}>
          {message.text}
          {message.kind === "conflict" && selected ? (
            <> <button type="button" className="btn ghost" onClick={() => open(selected.inspection_ref, { keepMessage: true })}>Reload the latest inspection</button></>
          ) : null}
        </div>
      ) : null}

      <form className="panel" onSubmit={create} noValidate aria-label="Create an inspection">
        <h3>Create an inspection</h3>
        <p className="subtle">A new inspection is always planned. It is started, completed or closed with the actions on its detail.</p>
        <div className="grid">
          <label className="field"><span>Code (optional)</span>
            <input name="code" value={form.code} onChange={setCreate} placeholder="IN-0001" maxLength={64} />
          </label>
          <label className="field"><span>Type</span>
            <select name="inspection_type" value={form.inspection_type} onChange={setCreate}>
              {types.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
            </select>
          </label>
          <label className="field grow"><span>Title</span>
            <input name="title" value={form.title} onChange={setCreate} placeholder="Final dimensional check" maxLength={MAX_TEXT.title} />
          </label>
          <label className="field grow"><span>Product</span>
            <select name="product_object_id" value={form.product_object_id} onChange={setCreate}>
              <option value="">No product</option>
              {productOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.name}</option>)}
            </select>
          </label>
          <label className="field grow"><span>Requirement</span>
            <input name="requirement_text" value={form.requirement_text} onChange={setCreate} maxLength={MAX_TEXT.requirement_text} />
          </label>
          <label className="field"><span>Characteristic</span>
            <input name="characteristic_ref" value={form.characteristic_ref} onChange={setCreate} maxLength={MAX_TEXT.characteristic_ref} />
          </label>
          <label className="field"><span>Organization id (optional)</span>
            <input name="organization_id" inputMode="numeric" value={form.organization_id} onChange={setCreate} placeholder="Tenant root" />
          </label>
          <label className="field"><span>Sample size</span>
            <input name="sample_size" inputMode="numeric" value={form.sample_size} onChange={setCreate} />
          </label>
          <label className="field"><span>Passed</span>
            <input name="passed_count" inputMode="numeric" value={form.passed_count} onChange={setCreate} />
          </label>
          <label className="field"><span>Failed</span>
            <input name="failed_count" inputMode="numeric" value={form.failed_count} onChange={setCreate} />
          </label>
        </div>
        {form.title || form.sample_size || form.passed_count || form.failed_count || form.organization_id ? (
          createProblems.length ? <ul className="subtle" aria-live="polite">{createProblems.map((p) => <li key={p}>{p}</li>)}</ul> : null
        ) : null}
        <button type="submit" className="btn" disabled={busy || createProblems.length > 0}>Create inspection</button>
      </form>

      <div className="panel">
        <h3>Inspections ({list.total})</h3>
        <div className="stack-row">
          <label className="field"><span>Status</span>
            <select value={filter.status} onChange={(event) => setFilter({ ...filter, status: event.target.value })}>
              <option value="">All</option>
              {statuses.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
            </select>
          </label>
          <label className="field"><span>Type</span>
            <select value={filter.type} onChange={(event) => setFilter({ ...filter, type: event.target.value })}>
              <option value="">All</option>
              {types.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
            </select>
          </label>
          <button type="button" className="btn ghost" disabled={listState.loading} onClick={() => loadList(1)}>Apply</button>
        </div>
        <DataState
          loading={listState.loading}
          error={listState.error}
          onRetry={() => loadList(list.page)}
          hasData={list.items.length > 0}
          isFiltered={isFiltered}
          onClearFilters={() => { const cleared = { status: "", type: "" }; setFilter(cleared); loadList(1, cleared); }}
          noun="inspections"
          emptyTitle="No inspections recorded"
          emptyMessage="Inspections you create with the form above will be listed here."
        >
          <table className="table">
            <thead><tr><th>Code</th><th>Title</th><th>Type</th><th>Product</th><th>Organization</th><th>Status</th><th>Sample</th><th>Completed</th><th></th></tr></thead>
            <tbody>
              {list.items.map((entry) => (
                <tr key={entry.inspection_ref} className={selected?.inspection_ref === entry.inspection_ref ? "selected" : ""}>
                  <td className="mono">{entry.code}</td>
                  <td>{entry.title}</td>
                  <td className="mono">{entry.inspection_type}</td>
                  <td>{product(entry.product_object_id)}</td>
                  <td className="mono">{entry.organization_id == null ? "Tenant root" : `#${entry.organization_id}`}</td>
                  <td><Badge tone={toneOf(entry.status)}>{entry.status}</Badge></td>
                  <td className="mono">{fmt(entry.sample_size)}</td>
                  <td className="mono">{when(entry.performed_at)}</td>
                  <td><button type="button" className="btn ghost" aria-label={`Open ${entry.code}`} onClick={() => open(entry.inspection_ref)}>Open</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="inline" role="navigation" aria-label="Inspection pages">
            <button type="button" className="btn ghost" disabled={listState.loading || list.page <= 1} onClick={() => loadList(list.page - 1)}>Previous</button>
            <span className="subtle">Page {list.page} of {pages}</span>
            <button type="button" className="btn ghost" disabled={listState.loading || list.page >= pages} onClick={() => loadList(list.page + 1)}>Next</button>
          </div>
        </DataState>
      </div>

      {selected && edit ? (
        <div className="panel" aria-label={`Inspection ${selected.code}`}>
          <h3>{selected.code} — {selected.title}</h3>
          <p>Status: <Badge tone={toneOf(selected.status)}>{selected.status}</Badge> <span className="subtle">version {selected.version}</span></p>
          <dl className="kv">
            <dt>Type</dt><dd>{selected.inspection_type}</dd>
            <dt>Organization</dt><dd>{selected.organization_id == null ? "Tenant root" : `Organization #${selected.organization_id}`}</dd>
            <dt>Product</dt><dd>{product(selected.product_object_id)}{selected.product_revision ? ` (revision ${selected.product_revision})` : ""}</dd>
            <dt>Requirement</dt><dd>{fmt(selected.requirement_text)}</dd>
            <dt>Characteristic</dt><dd>{fmt(selected.characteristic_ref)}</dd>
            <dt>Sample</dt><dd>{fmt(selected.sample_size)} (passed {fmt(selected.passed_count)}, failed {fmt(selected.failed_count)})</dd>
            <dt>Inspector</dt><dd>{selected.performed_by == null ? "Not started" : `User #${selected.performed_by}`}</dd>
            <dt>Completed</dt><dd>{when(selected.performed_at)}</dd>
            <dt>Linked issue</dt>
            <dd>{selected.quality_issue_id == null ? "–" : issue ? `${issue.code} — ${issue.title} (${issue.status})` : `Issue #${selected.quality_issue_id}`}</dd>
          </dl>

          <h4>Actions</h4>
          <div className="inline" role="group" aria-label="Inspection actions">
            {actions.map((info) => (
              <button key={info.action} type="button" className={`btn ${info.governed ? "danger" : "ghost"}`} disabled={busy} onClick={() => chooseAction(info)}>
                {info.label}
              </button>
            ))}
            {actions.length === 0 ? <span className="subtle">No status changes are available for this inspection.</span> : null}
          </div>
          {actions.length > 0 && source === "status" ? (
            <p className="subtle">Whether you may take an action is checked when you submit it.</p>
          ) : null}

          {readOnlyNote ? <p className="notice" role="note">{readOnlyNote}</p> : null}
          {editable ? (
            <form onSubmit={(event) => { event.preventDefault(); save(); }} noValidate aria-label="Edit inspection">
              <h4>Edit</h4>
              <div className="grid">
                {field("title", "Title", { maxLength: MAX_TEXT.title })}
                <label className="field"><span>Type</span>
                  <select name="inspection_type" value={edit.inspection_type} onChange={setEditField} disabled={busy || !fieldEditable(selected.status, "inspection_type")}>
                    {types.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
                  </select>
                </label>
                <label className="field"><span>Product</span>
                  <select name="product_object_id" value={edit.product_object_id} onChange={setEditField} disabled={busy || !fieldEditable(selected.status, "product_object_id")}>
                    <option value="">No product</option>
                    {productOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.code} — {entry.name}</option>)}
                  </select>
                </label>
                {field("requirement_text", "Requirement", { maxLength: MAX_TEXT.requirement_text })}
                {field("characteristic_ref", "Characteristic", { maxLength: MAX_TEXT.characteristic_ref })}
                {field("quality_issue_id", "Linked issue id", { inputMode: "numeric" })}
                {field("sample_size", "Sample size", { inputMode: "numeric" })}
                {field("passed_count", "Passed", { inputMode: "numeric" })}
                {field("failed_count", "Failed", { inputMode: "numeric" })}
              </div>
              {selected.status === "IN_PROGRESS" ? <p className="subtle">The type, characteristic and product are fixed once an inspection has started.</p> : null}
              {editProblems.length ? <ul className="subtle" aria-live="polite">{editProblems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
              <button type="submit" className="btn" disabled={busy || editProblems.length > 0}>Save changes</button>
            </form>
          ) : null}

          <h4>History</h4>
          <DataState
            loading={history.loading}
            error={history.error}
            onRetry={() => loadHistory(selected.inspection_ref)}
            hasData={history.items.length > 0}
            noun="history"
            emptyTitle="No status changes yet"
            emptyMessage="Starting, completing, cancelling, waiving or reopening this inspection is recorded here."
          >
            <table className="table">
              <thead><tr><th>When</th><th>Action</th><th>From</th><th>To</th><th>By</th><th>Reason</th><th>Details</th></tr></thead>
              <tbody>
                {history.items.map((h) => (
                  <tr key={h.id}>
                    <td className="mono">{when(h.created_at)}</td>
                    <td>{h.action}</td>
                    <td>{h.from_status}</td>
                    <td>{h.to_status}</td>
                    <td>{fmt(h.actor_username)}</td>
                    <td>{fmt(h.reason)}</td>
                    <td className="subtle">{detailText(h.detail)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </DataState>
        </div>
      ) : null}

      {dialog && selected ? (
        <InspectionTransitionDialog
          info={dialog}
          inspection={selected}
          onSubmit={(values) => performTransition(dialog.action, values)}
          onCancel={() => setDialog(null)}
          onReload={() => { setDialog(null); open(selected.inspection_ref); }}
        />
      ) : null}
    </>
  );
}

function detailText(detail) {
  if (!detail || typeof detail !== "object") return "";
  const parts = [];
  if (detail.sample_size != null) parts.push(`sample ${detail.sample_size}, passed ${detail.passed_count}, failed ${detail.failed_count}`);
  if (detail.finding_note) parts.push(`finding: ${detail.finding_note}`);
  if (detail.previous) parts.push(`previous result ${detail.previous.status} (passed ${detail.previous.passed_count ?? "–"}, failed ${detail.previous.failed_count ?? "–"})`);
  return parts.join("; ");
}
