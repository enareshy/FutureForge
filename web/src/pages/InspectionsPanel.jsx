import React, { useCallback, useEffect, useRef, useState } from "react";
import { manufacturingQuality as mq } from "../api.js";
import DataTable from "../components/DataTable.jsx";
import InspectionTransitionDialog from "../components/InspectionTransitionDialog.jsx";
import { formatError } from "../errors.js";
import { MAX_TEXT, fieldEditable, isEditableStatus, offeredActions, parseCount, validateCounts } from "../mfq/inspectionModel.js";
import { Badge, Banner, Breadcrumbs, Button, Drawer, Field, Input, KeyValues, RecordHeader, SavedViews, Section, Select, Steps, Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/index.ts";
import { localStamp } from "../ui/time.ts";

// The Inspections tab of the Manufacturing & Quality page, on the list / record templates used by purchase orders:
// a list with status views, "New inspection" in a side panel, and one inspection with its lifecycle actions in the header.
// It only consumes the existing APIs. The server is the authority for permission, organization scope, lifecycle and
// concurrency; this panel shows its answers and never decides for it.

const PAGE_SIZE = 20;
const INSPECTION_TYPES = ["INCOMING", "IN_PROCESS", "FINAL", "AUDIT", "SUPPLIER", "PERIODIC"];
const INSPECTION_STATUSES = ["PLANNED", "IN_PROGRESS", "PASSED", "FAILED", "WAIVED", "CANCELLED"];
const EMPTY_CREATE = { code: "", title: "", inspection_type: "FINAL", requirement_text: "", characteristic_ref: "", product_object_id: "", organization_id: "", sample_size: "", passed_count: "", failed_count: "" };

const STATUS = {
  PLANNED: ["Planned", "neutral"],
  IN_PROGRESS: ["In progress", "info"],
  PASSED: ["Passed", "good"],
  FAILED: ["Failed", "alert"],
  WAIVED: ["Waived", "attention"],
  CANCELLED: ["Cancelled", "neutral"],
};
const statusWord = (s) => STATUS[s]?.[0] || s;
const statusTone = (s) => STATUS[s]?.[1] || "neutral";
const typeWord = (t) => (t ? t.charAt(0) + t.slice(1).toLowerCase().replace(/_/g, " ") : "");
const fmt = (value) => (value === null || value === undefined || value === "" ? "–" : value);
const when = (value) => (value ? localStamp(value) : "");
const grid = "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3";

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
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState(null);
  const [opening, setOpening] = useState(false);
  const [message, setMessage] = useState({ kind: "", text: "" }); // kind: "error" | "notice" | "conflict"
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true; // React mounts twice in development: mark it live again on the second mount
    return () => { alive.current = false; };
  }, []);

  const product = (id) => {
    const found = productOptions.find((p) => Number(p.id) === Number(id));
    return found ? `${found.code} — ${found.name}` : id == null ? "" : `Product #${id}`;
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

  const applyFilter = (next) => {
    setFilter(next);
    loadList(1, next);
  };

  async function open(ref, { keepMessage = false } = {}) {
    if (!keepMessage) setMessage({ kind: "", text: "" });
    setOpening(true);
    try {
      const record = await mq.inspection(ref);
      if (alive.current) setSelected(record);
    } catch (err) {
      fail(err, "GET");
    } finally {
      if (alive.current) setOpening(false);
    }
  }

  const banner = message.text ? (
    <Banner tone={message.kind === "notice" ? "good" : "alert"} onClose={() => setMessage({ kind: "", text: "" })}>
      {message.text}
      {message.kind === "conflict" && selected ? (
        <> <Button size="small" variant="secondary" onClick={() => open(selected.inspection_ref, { keepMessage: true })}>Reload the latest inspection</Button></>
      ) : null}
    </Banner>
  ) : null;

  if (selected) {
    return (
      <div className="flex flex-col gap-4">
        {banner}
        <InspectionRecord
          key={selected.inspection_ref}
          record={selected}
          setRecord={setSelected}
          types={types}
          productOptions={productOptions}
          product={product}
          onBack={() => { setSelected(null); setMessage({ kind: "", text: "" }); loadList(list.page); }}
          onReload={() => open(selected.inspection_ref, { keepMessage: true })}
          onChanged={() => { loadList(list.page); onChanged?.(); }}
          ok={ok}
          fail={fail}
          clearMessage={() => setMessage({ kind: "", text: "" })}
        />
      </div>
    );
  }

  const pages = Math.max(1, Math.ceil(list.total / PAGE_SIZE));
  const views = [{ key: "all", label: "All" }, ...statuses.map((s) => ({ key: s, label: statusWord(s) }))];
  const columns = [
    {
      key: "title", header: "Inspection",
      render: (r) => (
        <button type="button" aria-label={`Open ${r.code}`} onClick={() => open(r.inspection_ref)} className="flex cursor-pointer flex-col items-start border-0 bg-transparent p-0 text-left">
          <span className="font-semibold text-accent hover:underline">{r.title}</span>
          <span className="text-xs text-muted">{r.code}</span>
        </button>
      ),
    },
    { key: "status", header: "Status", render: (r) => <Badge tone={statusTone(r.status)} size="small">{statusWord(r.status)}</Badge> },
    { key: "inspection_type", header: "Type", render: (r) => typeWord(r.inspection_type) },
    { key: "product", header: "Product", render: (r) => <span className="text-sm">{product(r.product_object_id) || <span className="text-muted">None</span>}</span> },
    { key: "sample", header: "Result", render: (r) => (r.sample_size == null ? <span className="text-muted">Not counted</span> : <span className="tabular-nums text-sm">{fmt(r.passed_count)} passed, {fmt(r.failed_count)} failed of {r.sample_size}</span>) },
    { key: "performed_at", header: "Completed", render: (r) => (r.performed_at ? <span className="tabular-nums text-sm">{when(r.performed_at)}</span> : <span className="text-muted">Not yet</span>) },
  ];

  return (
    <div className="flex flex-col gap-4">
      {banner}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="m-0 text-xl font-semibold">Inspections</h2>
          <p className="m-0 mt-1 text-sm text-muted">Plan a check, start it, then record pass or fail with the counts.</p>
        </div>
        <Button onClick={() => setCreating(true)}>New inspection</Button>
      </div>

      <SavedViews views={views} value={filter.status || "all"} onChange={(s) => applyFilter({ ...filter, status: s === "all" ? "" : s })} label="Inspection views" />

      <DataTable
        label="Inspections"
        noun="inspections"
        columns={columns}
        rows={list.items}
        rowKey={(r) => r.inspection_ref}
        loading={listState.loading || opening}
        error={listState.error}
        onRetry={() => loadList(list.page)}
        isFiltered={Boolean(filter.status || filter.type)}
        emptyMessage="No inspections yet."
        emptyFilteredMessage="No inspections match these filters."
        emptyAction={filter.status || filter.type
          ? <Button size="small" variant="secondary" onClick={() => applyFilter({ status: "", type: "" })}>Show all inspections</Button>
          : <Button size="small" onClick={() => setCreating(true)}>New inspection</Button>}
        toolbar={
          <div className="flex w-full flex-wrap items-center gap-2 pb-3">
            <Select aria-label="Type" value={filter.type} onChange={(e) => applyFilter({ ...filter, type: e.target.value })} className="h-10 max-w-56 text-sm">
              <option value="">Every type</option>
              {types.map((t) => <option key={t} value={t}>{typeWord(t)}</option>)}
            </Select>
            <span className="ml-auto text-sm text-muted">{list.total} inspection{list.total === 1 ? "" : "s"}</span>
          </div>
        }
      />
      {pages > 1 ? (
        <div className="flex items-center gap-3" role="navigation" aria-label="Inspection pages">
          <Button size="small" variant="secondary" disabled={listState.loading || list.page <= 1} onClick={() => loadList(list.page - 1)}>Previous</Button>
          <span className="text-sm text-muted">Page {list.page} of {pages}</span>
          <Button size="small" variant="secondary" disabled={listState.loading || list.page >= pages} onClick={() => loadList(list.page + 1)}>Next</Button>
        </div>
      ) : null}

      <Drawer open={creating} onClose={() => setCreating(false)} title="New inspection">
        <NewInspection
          types={types}
          productOptions={productOptions}
          onCancel={() => setCreating(false)}
          onCreated={async (created) => {
            setCreating(false);
            ok(`Inspection ${created.code} planned.`);
            // The create response has no action list; the detail does, computed for this user at the inspection's organization.
            await open(created.inspection_ref, { keepMessage: true });
            loadList(1);
            onChanged?.();
          }}
        />
      </Drawer>
    </div>
  );
}

function NewInspection({ types, productOptions, onCancel, onCreated }) {
  const [form, setForm] = useState(EMPTY_CREATE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [more, setMore] = useState(false);
  const lock = useRef(false);
  const set = (event) => setForm({ ...form, [event.target.name]: event.target.value });
  const problems = [
    ...(form.title.trim() ? [] : ["A title is required."]),
    ...(form.organization_id.trim() && !/^\d+$/.test(form.organization_id.trim()) ? ["Organization must be an id (a whole number), or empty for the tenant root."] : []),
    ...validateCounts(form),
  ];

  async function submit(event) {
    event.preventDefault();
    if (lock.current || problems.length) return;
    lock.current = true;
    setBusy(true);
    setError("");
    // Only fields the server accepts from a caller. No status, inspector, completion time, audit identity or version.
    const body = { title: form.title.trim(), inspection_type: form.inspection_type };
    if (form.code.trim()) body.code = form.code.trim();
    if (form.requirement_text.trim()) body.requirement_text = form.requirement_text.trim();
    if (form.characteristic_ref.trim()) body.characteristic_ref = form.characteristic_ref.trim();
    if (form.product_object_id) body.product_object_id = Number(form.product_object_id);
    if (form.organization_id.trim()) body.organization_id = Number(form.organization_id.trim());
    for (const key of ["sample_size", "passed_count", "failed_count"]) if (parseCount(form[key]) !== null) body[key] = parseCount(form[key]);
    try {
      await onCreated(await mq.createInspection(body));
    } catch (err) {
      setError(formatError(err, { method: "POST" }));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const touched = form.title || form.sample_size || form.passed_count || form.failed_count || form.organization_id;
  return (
    <form onSubmit={submit} noValidate aria-label="Create an inspection" className="flex flex-col gap-4">
      <p className="m-0 text-sm text-muted">A new inspection starts as planned. Start it and record the result from its page.</p>
      {error ? <Banner tone="alert">{error}</Banner> : null}
      <Field label="Title"><Input name="title" value={form.title} onChange={set} placeholder="Final dimensional check" maxLength={MAX_TEXT.title} autoFocus /></Field>
      <Field label="Type">
        <Select name="inspection_type" value={form.inspection_type} onChange={set}>
          {types.map((t) => <option key={t} value={t}>{typeWord(t)}</option>)}
        </Select>
      </Field>
      <Field label="Product">
        <Select name="product_object_id" value={form.product_object_id} onChange={set}>
          <option value="">No product</option>
          {productOptions.map((p) => <option key={p.id} value={p.id}>{p.code} — {p.name}</option>)}
        </Select>
      </Field>
      <Field label="Requirement"><Input name="requirement_text" value={form.requirement_text} onChange={set} maxLength={MAX_TEXT.requirement_text} placeholder="What must be true" /></Field>
      <Field label="Characteristic"><Input name="characteristic_ref" value={form.characteristic_ref} onChange={set} maxLength={MAX_TEXT.characteristic_ref} /></Field>
      <div className="grid grid-cols-3 gap-2">
        <Field label="Sample size"><Input name="sample_size" inputMode="numeric" value={form.sample_size} onChange={set} /></Field>
        <Field label="Passed"><Input name="passed_count" inputMode="numeric" value={form.passed_count} onChange={set} /></Field>
        <Field label="Failed"><Input name="failed_count" inputMode="numeric" value={form.failed_count} onChange={set} /></Field>
      </div>
      <button type="button" className="self-start border-0 bg-transparent p-0 text-sm text-accent hover:underline" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Fewer options" : "More options: code and organization"}</button>
      {more ? (
        <>
          <Field label="Code (optional)"><Input name="code" value={form.code} onChange={set} placeholder="IN-0001" maxLength={64} /></Field>
          <Field label="Organization id (optional)"><Input name="organization_id" inputMode="numeric" value={form.organization_id} onChange={set} placeholder="Tenant root" /></Field>
        </>
      ) : null}
      {touched && problems.length ? <ul className="m-0 pl-5 text-sm text-danger" aria-live="polite">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || problems.length > 0}>Create inspection</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function InspectionRecord({ record, setRecord, types, productOptions, product, onBack, onReload, onChanged, ok, fail, clearMessage }) {
  const [edit, setEdit] = useState(() => editFormOf(record));
  const [history, setHistory] = useState({ items: [], loading: true, error: null });
  const [issue, setIssue] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState("details");
  const lock = useRef(false);

  const loadHistory = useCallback(async () => {
    setHistory((h) => ({ ...h, loading: true, error: null }));
    try {
      const res = await mq.inspectionHistory(record.inspection_ref);
      setHistory({ items: res?.items || [], loading: false, error: null });
    } catch (error) {
      setHistory({ items: [], loading: false, error });
    }
  }, [record.inspection_ref]);
  useEffect(() => { loadHistory(); }, [loadHistory]);
  // A reload after a version conflict brings a newer record: start the edit form from it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setEdit(editFormOf(record)); }, [record.version]);
  useEffect(() => {
    setIssue(null);
    if (record.quality_issue_id == null) return;
    mq.issue(record.quality_issue_id).then(setIssue).catch(() => { /* the issue may be outside what this user can read; the id is still shown */ });
  }, [record.quality_issue_id]);

  const show = (next) => {
    setRecord(next);
    setEdit(editFormOf(next));
  };

  // ── routine edit ─────────────────────────────────────────────────────────
  const editable = isEditableStatus(record.status);
  const setField = (event) => setEdit({ ...edit, [event.target.name]: event.target.value });
  const before = editFormOf(record);
  const changes = () => {
    const body = {};
    for (const key of Object.keys(edit)) {
      if (!fieldEditable(record.status, key) || edit[key] === before[key]) continue;
      if (["sample_size", "passed_count", "failed_count"].includes(key)) body[key] = parseCount(edit[key]);
      else if (["product_object_id", "quality_issue_id"].includes(key)) body[key] = edit[key] === "" ? null : Number(edit[key]);
      else body[key] = edit[key].trim();
    }
    return body;
  };
  const dirty = Object.keys(changes()).length > 0;
  const problems = editable
    ? [
        ...(fieldEditable(record.status, "title") && !edit.title.trim() ? ["A title is required."] : []),
        ...(["quality_issue_id", "product_object_id"].filter((k) => edit[k] !== "" && !/^\d+$/.test(edit[k])).map((k) => `${k === "quality_issue_id" ? "Linked issue" : "Product"} must be an id.`)),
        ...validateCounts(edit),
      ]
    : [];

  async function save() {
    if (lock.current || problems.length) return;
    const body = changes();
    if (!Object.keys(body).length) return ok("Nothing to save: no field was changed.");
    lock.current = true;
    setBusy(true);
    clearMessage();
    try {
      const updated = await mq.updateInspection(record.inspection_ref, { version: record.version, ...body });
      // A routine edit does not return the lifecycle list; keep the one we had so the actions stay accurate.
      show({ ...updated, ...(Array.isArray(record.allowed_transitions) ? { allowed_transitions: record.allowed_transitions } : {}) });
      ok(`Inspection ${updated.code} saved.`);
      onChanged();
    } catch (err) {
      fail(err, "PUT");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────
  async function performTransition(action, values) {
    const updated = await mq.transitionInspection(record.inspection_ref, { action, version: record.version, ...values });
    setDialog(null);
    show(updated);
    ok(`Inspection ${updated.code} is now ${statusWord(updated.status).toLowerCase()}.`);
    await loadHistory();
    onChanged();
    return updated;
  }

  async function startNow(info) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    clearMessage();
    try {
      await performTransition(info.action, {});
    } catch (err) {
      fail(err);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const choose = (info) => (info.action === "start" ? startNow(info) : setDialog(info));
  const { actions, source } = offeredActions(record);
  const canReopen = actions.some((a) => a.action === "reopen");
  const finished = ["PASSED", "FAILED", "WAIVED", "CANCELLED"].includes(record.status);
  const readOnlyNote = editable ? "" : ["PASSED", "FAILED"].includes(record.status)
    ? `This inspection is ${statusWord(record.status).toLowerCase()} and cannot be edited.${canReopen ? " Reopen it to correct the result." : ""}`
    : `This inspection is ${statusWord(record.status).toLowerCase()} and final: it cannot be edited or changed again.`;

  const steps = [
    { label: "Planned", state: record.status === "PLANNED" ? "current" : "done" },
    { label: "In progress", state: record.status === "IN_PROGRESS" ? "current" : record.status === "PLANNED" ? "todo" : "done" },
    { label: finished ? statusWord(record.status) : "Result", state: finished ? "done" : "todo" },
  ];

  const sample = Number(record.sample_size) || 0;
  const passed = Number(record.passed_count) || 0;
  const failed = Number(record.failed_count) || 0;

  const text = (name, label, props = {}) => (
    <Field label={label}><Input name={name} value={edit[name]} onChange={setField} disabled={busy || !fieldEditable(record.status, name)} {...props} /></Field>
  );

  return (
    <section aria-label={`Inspection ${record.code}`} className="flex flex-col gap-4">
      <Breadcrumbs items={[{ label: "Quality" }, { label: "Inspections", onClick: onBack }, { label: record.code }]} />
      <RecordHeader
        title={record.title}
        status={<Badge tone={statusTone(record.status)}>{statusWord(record.status)}</Badge>}
        meta={<>{record.code} · {typeWord(record.inspection_type)}{record.product_object_id != null ? ` · ${product(record.product_object_id)}` : ""}</>}
        actions={actions.length ? (
          <div role="group" aria-label="Inspection actions" className="flex flex-wrap gap-2">
            {actions.map((info) => (
              <Button key={info.action} size="small" variant={info.governed ? "secondary" : info.action === "fail" ? "secondary" : "primary"} disabled={busy} onClick={() => choose(info)}>{info.label}</Button>
            ))}
          </div>
        ) : <div role="group" aria-label="Inspection actions" />}
      >
        <Steps label="Inspection progress" steps={steps} />
      </RecordHeader>

      {actions.length === 0 ? <p className="m-0 text-sm text-muted">No status changes are available for this inspection.</p> : null}
      {actions.length > 0 && source === "status" ? <p className="m-0 text-sm text-muted">Whether you may take an action is checked when you submit it.</p> : null}
      {readOnlyNote ? <Banner tone="info">{readOnlyNote}</Banner> : null}

      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_560px]">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label="Inspection sections">
              <TabsTrigger value="details">Details</TabsTrigger>
              <TabsTrigger value="history">History {history.items.length ? `(${history.items.length})` : ""}</TabsTrigger>
            </TabsList>

            <TabsContent value="details">
              {editable ? (
                <form onSubmit={(event) => { event.preventDefault(); save(); }} noValidate aria-label="Edit inspection" className="flex flex-col gap-4">
                  <Section title="What is checked">
                    <div className={grid}>
                      <div className="sm:col-span-2">{text("title", "Title", { maxLength: MAX_TEXT.title })}</div>
                      <Field label="Type">
                        <Select name="inspection_type" value={edit.inspection_type} onChange={setField} disabled={busy || !fieldEditable(record.status, "inspection_type")}>
                          {types.map((t) => <option key={t} value={t}>{typeWord(t)}</option>)}
                        </Select>
                      </Field>
                      <Field label="Product">
                        <Select name="product_object_id" value={edit.product_object_id} onChange={setField} disabled={busy || !fieldEditable(record.status, "product_object_id")}>
                          <option value="">No product</option>
                          {productOptions.map((p) => <option key={p.id} value={p.id}>{p.code} — {p.name}</option>)}
                        </Select>
                      </Field>
                      {text("characteristic_ref", "Characteristic", { maxLength: MAX_TEXT.characteristic_ref })}
                      {text("quality_issue_id", "Linked issue id", { inputMode: "numeric" })}
                      <div className="sm:col-span-2 lg:col-span-3">{text("requirement_text", "Requirement", { maxLength: MAX_TEXT.requirement_text })}</div>
                    </div>
                    {record.status === "IN_PROGRESS" ? <p className="m-0 text-sm text-muted">The type, characteristic and product are fixed once an inspection has started.</p> : null}
                  </Section>
                  <Section title="Counts so far">
                    <div className="grid grid-cols-3 gap-3 sm:max-w-md">
                      {text("sample_size", "Sample size", { inputMode: "numeric" })}
                      {text("passed_count", "Passed", { inputMode: "numeric" })}
                      {text("failed_count", "Failed", { inputMode: "numeric" })}
                    </div>
                  </Section>
                  {problems.length ? <ul className="m-0 pl-5 text-sm text-danger" aria-live="polite">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
                  <div className="sticky bottom-0 flex gap-2 border-0 border-t border-solid border-border bg-background py-3">
                    <Button type="submit" disabled={busy || problems.length > 0 || !dirty}>Save changes</Button>
                    {dirty ? <Button type="button" variant="secondary" onClick={() => setEdit(editFormOf(record))}>Discard changes</Button> : <span className="self-center text-sm text-muted">No unsaved changes</span>}
                  </div>
                </form>
              ) : (
                <Section title="What was checked">
                  <KeyValues items={[
                    { label: "Type", value: typeWord(record.inspection_type) },
                    { label: "Product", value: record.product_object_id == null ? "None" : `${product(record.product_object_id)}${record.product_revision ? ` (revision ${record.product_revision})` : ""}` },
                    { label: "Requirement", value: fmt(record.requirement_text) },
                    { label: "Characteristic", value: fmt(record.characteristic_ref) },
                  ]} />
                </Section>
              )}
            </TabsContent>

            <TabsContent value="history">
              <Section title="History">
                {history.loading ? <p className="m-0 text-sm text-muted">Loading the history…</p>
                  : history.error ? <Banner tone="alert">{formatError(history.error, { method: "GET" })} <Button size="small" variant="secondary" onClick={loadHistory}>Try again</Button></Banner>
                  : history.items.length ? (
                    <ol aria-label="History" className="m-0 flex list-none flex-col gap-3 p-0">
                      {history.items.map((h) => (
                        <li key={h.id} className="flex gap-3 text-sm">
                          <span className="w-32 shrink-0 tabular-nums text-muted">{when(h.created_at)}</span>
                          <span>
                            <span className="font-semibold">{h.actor_username || "System"}</span> {h.action}: {statusWord(h.from_status)} → {statusWord(h.to_status)}
                            {h.reason ? <span className="block text-muted">“{h.reason}”</span> : null}
                            {detailText(h.detail) ? <span className="block text-xs text-muted">{detailText(h.detail)}</span> : null}
                          </span>
                        </li>
                      ))}
                    </ol>
                  ) : <p className="m-0 text-sm text-muted">Starting, completing, cancelling, waiving or reopening this inspection is recorded here.</p>}
              </Section>
            </TabsContent>
          </Tabs>
        </div>

        <aside className="grid min-w-0 flex-[1_1_300px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
          <Section title="Result">
            {sample ? (
              <>
                <div className="flex items-baseline gap-2">
                  <span className="text-3xl font-semibold tabular-nums">{passed}</span>
                  <span className="text-sm text-muted">of {sample} passed{failed ? `, ${failed} failed` : ""}</span>
                </div>
                <div className="flex h-2 overflow-hidden rounded-full bg-surface-2" role="img" aria-label={`${passed} passed, ${failed} failed, ${Math.max(0, sample - passed - failed)} not counted, of ${sample}`}>
                  <span className="bg-ok" style={{ width: `${(passed / sample) * 100}%` }} />
                  <span className="bg-danger" style={{ width: `${(failed / sample) * 100}%` }} />
                </div>
              </>
            ) : <p className="m-0 text-sm text-muted">No sample counted yet.</p>}
          </Section>
          <Section title="Summary">
            <KeyValues columns={1} items={[
              { label: "Inspector", value: record.performed_by == null ? "Not started" : `User #${record.performed_by}` },
              { label: "Completed", value: when(record.performed_at) || "Not yet" },
              { label: "Organization", value: record.organization_id == null ? "Tenant root" : `Organization #${record.organization_id}` },
              { label: "Linked issue", value: record.quality_issue_id == null ? "None" : issue ? `${issue.code} — ${issue.title} (${issue.status})` : `Issue #${record.quality_issue_id}` },
              { label: "Version", value: `version ${record.version}` },
            ]} />
          </Section>
        </aside>
      </div>

      {dialog ? (
        <InspectionTransitionDialog
          info={dialog}
          inspection={record}
          onSubmit={(values) => performTransition(dialog.action, values)}
          onCancel={() => setDialog(null)}
          onReload={() => { setDialog(null); onReload(); }}
        />
      ) : null}
    </section>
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
