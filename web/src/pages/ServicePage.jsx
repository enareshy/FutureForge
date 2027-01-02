import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Badge, Breadcrumbs, Button, Drawer, Page, RecordHeader, SavedViews } from "../ui/index.ts";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { KINDS, KIND_LABEL, STATUS_LABEL, STATUS_TONE, allowed, buildActionBody, buildPlanBody, buildRequestBody, listQuery, partText, reportRows, subjectText } from "../service/model.js";

// Service: requests for work on units that are already in the field or on the factory's own machines (maintenance), the work done on them, and each unit's
// as-maintained record (what was built into it, changed by what service did since). The server holds every rule; this page checks the obvious mistakes first and shows the server's answer plainly.

function useAsync(loader, key) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: "loading" }));
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  return { ...state, reload: useCallback(() => setNonce((n) => n + 1), []) };
}

function useWrite(onDone) {
  const feedback = useFeedback();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn, message) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fn();
      feedback.success(message);
      await onDone?.(res);
      return res;
    } catch (e) {
      setError(e);
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { run, error, busy, clear: () => setError(null) };
}

const Errors = ({ list }) =>
  list?.length ? (
    <ul className="sf-errors" role="alert">
      {list.map((e) => (
        <li key={e}>{e}</li>
      ))}
    </ul>
  ) : null;

function Field({ label, children }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

function NewRequest({ onCreated }) {
  const [form, setForm] = useState({ for: "unit", item: "", serial_number: "", machine: "", title: "", description: "", customer_ref: "", priority: "3" });
  const [problems, setProblems] = useState([]);
  const [machines, setMachines] = useState(null);
  const w = useWrite(onCreated);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  useEffect(() => {
    if (form.for !== "machine" || machines) return;
    mes
      .resources("?page_size=200")
      .then((res) => setMachines((res?.items ?? []).filter((m) => m.resource_type !== "OPERATOR" && m.status !== "RETIRED")))
      .catch(() => setMachines([]));
  }, [form.for, machines]);
  return (
    <section className="flex flex-col gap-1" aria-label="New service request">
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <div className="flex flex-col">
        <Field label="For">
          <select value={form.for} onChange={(e) => set({ for: e.target.value })}>
            <option value="unit">A unit in the field</option>
            <option value="machine">A machine in the factory</option>
          </select>
        </Field>
        {form.for === "machine" ? (
          <Field label="Machine">
            <select value={form.machine} onChange={(e) => set({ machine: e.target.value })}>
              <option value="">{machines ? "Choose a machine" : "Loading machines…"}</option>
              {(machines ?? []).map((m) => (
                <option key={m.id} value={m.code}>
                  {m.code} {m.name}
                  {m.status !== "ACTIVE" ? ` (${m.status.toLowerCase().replace(/_/g, " ")})` : ""}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <>
            <Field label="Item">
              <input value={form.item} onChange={(e) => set({ item: e.target.value })} />
            </Field>
            <Field label="Serial number">
              <input value={form.serial_number} onChange={(e) => set({ serial_number: e.target.value })} />
            </Field>
          </>
        )}
        <Field label="Title">
          <input value={form.title} onChange={(e) => set({ title: e.target.value })} />
        </Field>
        <Field label="Customer reference">
          <input value={form.customer_ref} onChange={(e) => set({ customer_ref: e.target.value })} />
        </Field>
        <Field label="Priority (1 most urgent)">
          <select value={form.priority} onChange={(e) => set({ priority: e.target.value })}>
            {[1, 2, 3, 4, 5].map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="flex flex-col">
        <label className="field">
          <span>What is wrong</span>
          <textarea rows={3} value={form.description} onChange={(e) => set({ description: e.target.value })} />
        </label>
        <button
          type="button"
          className="btn self-start"
          disabled={w.busy}
          onClick={async () => {
            const built = buildRequestBody(form);
            setProblems(built.errors || []);
            if (built.errors) return;
            const res = await w.run(() => mes.createServiceRequest(built.body), "Service request logged.");
            if (res) setForm({ ...form, serial_number: "", title: "", description: "", customer_ref: "" });
          }}
        >
          Log request
        </button>
      </div>
      <Errors list={problems} />
    </section>
  );
}

function RecordWork({ request, onDone }) {
  const blank = { kind: "REPLACE", item: "", removed_item: "", removed_type: "lot", removed_number: "", installed_item: "", installed_type: "lot", installed_number: "", quantity: "1", minutes: "", find_ref: "", note: "" };
  const [form, setForm] = useState(blank);
  const [problems, setProblems] = useState([]);
  const w = useWrite(onDone);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const takesOff = form.kind === "REPLACE" || form.kind === "REMOVE";
  const putsIn = form.kind === "REPLACE" || form.kind === "ADD";
  const partFields = (prefix, label) => (
    <fieldset className="sv-part">
      <legend>{label}</legend>
      <Field label={`${label}: item`}>
        <input value={form[`${prefix}_item`]} onChange={(e) => set({ [`${prefix}_item`]: e.target.value })} />
      </Field>
      <Field label={`${label}: kind`}>
        <select value={form[`${prefix}_type`]} onChange={(e) => set({ [`${prefix}_type`]: e.target.value })}>
          <option value="lot">Lot</option>
          <option value="serial">Serial</option>
        </select>
      </Field>
      <Field label={`${label}: number`}>
        <input value={form[`${prefix}_number`]} onChange={(e) => set({ [`${prefix}_number`]: e.target.value })} />
      </Field>
    </fieldset>
  );
  return (
    <section className="sk-form" aria-label="Record work">
      <h4>Record work</h4>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <div className="row">
        <Field label="What was done">
          <select value={form.kind} onChange={(e) => set({ kind: e.target.value })}>
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </Field>
        {takesOff ? partFields("removed", "Taken off") : null}
        {putsIn ? partFields("installed", "Put in") : null}
      </div>
      <div className="row">
        <Field label="Quantity">
          <input inputMode="decimal" value={form.quantity} onChange={(e) => set({ quantity: e.target.value })} />
        </Field>
        <Field label="Minutes">
          <input inputMode="decimal" value={form.minutes} onChange={(e) => set({ minutes: e.target.value })} />
        </Field>
        <Field label="Position (find number)">
          <input value={form.find_ref} onChange={(e) => set({ find_ref: e.target.value })} />
        </Field>
        <label className="field grow">
          <span>Note</span>
          <input value={form.note} onChange={(e) => set({ note: e.target.value })} />
        </label>
        <button
          type="button"
          className="btn secondary"
          disabled={w.busy}
          onClick={async () => {
            const built = buildActionBody(form);
            setProblems(built.errors || []);
            if (built.errors) return;
            const res = await w.run(() => mes.serviceStep(request.number, "actions", built.body), "Work recorded.");
            if (res) setForm({ ...blank, kind: form.kind });
          }}
        >
          Record
        </button>
      </div>
      <Errors list={problems} />
    </section>
  );
}

function Detail({ number, onChanged }) {
  const { status, data, error, reload } = useAsync(() => mes.serviceRequest(number), number);
  const [plan, setPlan] = useState({ planned_start: "", plan_note: "" });
  const [text, setText] = useState({ summary: "", reason: "" });
  const [problems, setProblems] = useState([]);
  const done = async () => {
    reload();
    onChanged?.();
  };
  const w = useWrite(done);
  if (status === "loading" && !data) return <p role="status" className="muted">Loading…</p>;
  if (error && !data) return <ErrorNotice error={error} ctx={{ method: "GET" }} />;
  const r = data;
  const can = allowed(r.status);
  const step = (name, body, message) => w.run(() => mes.serviceStep(r.number, name, body), message);
  return (
    <section className="flex flex-col gap-4" aria-label={`Request ${r.number}`}>
      <RecordHeader
        title={r.title || r.number}
        status={<Badge tone={{ ok: "good", warn: "attention", info: "info" }[STATUS_TONE[r.status]] || "neutral"}>{STATUS_LABEL[r.status]}</Badge>}
        meta={
          <span>
            {r.number} · {subjectText(r)}
            {r.customer_ref ? ` · ${r.customer_ref}` : ""} · Priority {r.priority}
            {r.planned_start ? ` · planned ${new Date(r.planned_start).toLocaleString()}` : ""}
            {r.assigned_to ? ` · ${r.assigned_to.name}` : ""}
          </span>
        }
      >
        {r.description ? <p className="m-0 text-sm text-muted">{r.description}</p> : null}
      </RecordHeader>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <Errors list={problems} />
      {can.plan ? (
        <div className="row" role="group" aria-label="Plan">
          <Field label="Planned for">
            <input type="datetime-local" value={plan.planned_start} onChange={(e) => setPlan({ ...plan, planned_start: e.target.value })} />
          </Field>
          <label className="field grow">
            <span>Plan note</span>
            <input value={plan.plan_note} onChange={(e) => setPlan({ ...plan, plan_note: e.target.value })} />
          </label>
          <button
            type="button"
            className="btn secondary"
            disabled={w.busy}
            onClick={async () => {
              const built = buildPlanBody(plan);
              setProblems(built.errors || []);
              if (!built.errors) await step("plan", built.body, "Planned.");
            }}
          >
            Plan
          </button>
          {can.start ? (
            <button type="button" className="btn" disabled={w.busy} onClick={() => step("start", {}, "Service started.")}>
              Start service
            </button>
          ) : null}
        </div>
      ) : null}
      {r.actions?.length ? (
        <table aria-label="Work done">
          <thead>
            <tr><th>What</th><th>Taken off</th><th>Put in</th><th>Minutes</th><th>Note</th></tr>
          </thead>
          <tbody>
            {r.actions.map((a) => (
              <tr key={a.id}>
                <td>{KIND_LABEL[a.kind]}</td>
                <td>{partText(a.removed, a.quantity)}</td>
                <td>{partText(a.installed, a.quantity)}</td>
                <td>{a.minutes}</td>
                <td>{a.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted">No work recorded yet.</p>
      )}
      {can.record ? <RecordWork request={r} onDone={done} /> : null}
      {can.complete ? (
        <div className="row" role="group" aria-label="Complete">
          <label className="field grow">
            <span>Summary</span>
            <input value={text.summary} onChange={(e) => setText({ ...text, summary: e.target.value })} />
          </label>
          <button type="button" className="btn" disabled={w.busy} onClick={() => step("complete", { summary: text.summary.trim() }, "Service completed.")}>
            Complete
          </button>
        </div>
      ) : null}
      {can.cancel ? (
        <div className="row" role="group" aria-label="Cancel">
          <label className="field grow">
            <span>Reason for cancelling</span>
            <input value={text.reason} onChange={(e) => setText({ ...text, reason: e.target.value })} />
          </label>
          <button
            type="button"
            className="btn ghost"
            disabled={w.busy}
            onClick={async () => {
              if (!text.reason.trim()) return setProblems(["Say why it is cancelled."]);
              setProblems([]);
              await step("cancel", { reason: text.reason.trim() }, "Request cancelled.");
            }}
          >
            Cancel request
          </button>
        </div>
      ) : null}
      {r.summary ? <p>{r.summary}</p> : null}
      {r.cancel_reason ? <p className="muted">Cancelled: {r.cancel_reason}</p> : null}
    </section>
  );
}

function AsMaintained() {
  const [form, setForm] = useState({ item: "", serial: "" });
  const [asked, setAsked] = useState(null);
  const { status, data, error } = useAsync(() => (asked ? mes.asMaintained(asked.serial, asked.item) : null), JSON.stringify(asked));
  const line = (e) => `${e.item_number} ${e.lot_number ? `lot ${e.lot_number}` : `serial ${e.serial_number}`}${e.lot_number && e.quantity !== 1 ? ` (x${e.quantity})` : ""}`;
  return (
    <section aria-label="As-maintained record">
      <div className="row">
        <Field label="Item">
          <input value={form.item} onChange={(e) => setForm({ ...form, item: e.target.value })} />
        </Field>
        <Field label="Serial number">
          <input value={form.serial} onChange={(e) => setForm({ ...form, serial: e.target.value })} />
        </Field>
        <button type="button" className="btn secondary" disabled={!form.serial.trim() || !form.item.trim()} onClick={() => setAsked({ item: form.item.trim(), serial: form.serial.trim() })}>
          Show
        </button>
      </div>
      {asked && status !== "loading" && error ? <ErrorNotice error={error} ctx={{ method: "GET" }} /> : null}
      {data ? (
        <div className="sv-maintained">
          <h4>
            {data.serial.item_number} serial {data.serial.serial_number}
          </h4>
          {!data.changed ? <p className="muted">Nothing has been changed since it was built.</p> : null}
          <h5>In the unit now</h5>
          <ul aria-label="In the unit now">
            {data.current.map((e) => (
              <li key={`${e.item_number}${e.lot_number}${e.serial_number}`}>
                {line(e)} <span className="muted">{e.source === "service" ? `fitted in ${e.request}${e.pending ? " (not yet completed)" : ""}` : "as built"}</span>
              </li>
            ))}
          </ul>
          {data.removed.length ? (
            <>
              <h5>Taken off</h5>
              <ul aria-label="Taken off">
                {data.removed.map((e, i) => (
                  <li key={i}>
                    {line(e)} <span className="muted">removed in {e.request}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Report() {
  const { status, data, error } = useAsync(() => mes.serviceReport(""), 0);
  return (
    <DataState loading={status === "loading"} error={error} hasData={Boolean(data)} noun="service report" emptyTitle="No service work yet">
      <dl className="sv-report" aria-label="Service report, last 90 days">
        {reportRows(data).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {data?.parts_fitted?.length ? (
        <>
          <h4>Parts fitted most</h4>
          <ul>
            {data.parts_fitted.map((p) => (
              <li key={p.item_number}>
                {p.item_number}: {p.quantity}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </DataState>
  );
}

const VIEWS = [
  { key: "requests", label: "Requests" },
  { key: "unit", label: "A unit's record" },
  { key: "report", label: "Report" },
];

export default function ServicePage() {
  const [params, setParams] = useSearchParams();
  const tab = VIEWS.some((v) => v.key === params.get("view")) ? params.get("view") : "requests";
  const open = params.get("request");
  const setTab = (key) => setParams(key === "requests" ? {} : { view: key });
  const setOpen = (number) => setParams(number ? { request: number } : {});
  const [filters, setFilters] = useState({ status: "", q: "", mine: false });
  const [creating, setCreating] = useState(false);
  const query = listQuery(filters);
  const list = useAsync(() => mes.serviceRequests(query), query);
  const items = list.data?.items || [];
  if (open) {
    return (
      <Page>
        <Breadcrumbs items={[{ label: "Service", onClick: () => setOpen(null) }, { label: open }]} />
        <Detail key={open} number={open} onChanged={list.reload} />
      </Page>
    );
  }
  return (
    <Page title="Service" subtitle="Work on units already in the field, and what is in each unit now." actions={<Button onClick={() => setCreating(true)}>Log a request</Button>}>
      <SavedViews label="Views" views={VIEWS} value={tab} onChange={setTab} />
      <Drawer open={creating} onClose={() => setCreating(false)} title="Log a service request" className="legacy-surface">
        <NewRequest
          onCreated={(created) => {
            list.reload();
            setCreating(false);
            if (created?.number) setOpen(created.number);
          }}
        />
      </Drawer>
      {tab === "requests" ? (
        <>
          <div className="row">
            <Field label="Status">
              <select value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
                <option value="">All</option>
                <option value="OPEN,PLANNED,IN_SERVICE">Not finished</option>
                {Object.entries(STATUS_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Search">
              <input type="search" value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} />
            </Field>
            <label className="flex h-10 items-center gap-2 text-sm">
              <input type="checkbox" checked={filters.mine} onChange={(e) => setFilters({ ...filters, mine: e.target.checked })} />
              Assigned to me
            </label>
          </div>
          <DataState loading={list.status === "loading"} error={list.error} hasData={items.length > 0} isFiltered={Boolean(query)} noun="service requests" emptyTitle="No service requests" emptyMessage="Use Log a request when a unit in the field or a machine needs work.">
            <table aria-label="Service requests">
              <thead>
                <tr><th>Request</th><th>For</th><th>Title</th><th>Priority</th><th>Status</th><th>Planned</th></tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <button type="button" className="link" onClick={() => setOpen(r.number)}>
                        {r.number}
                      </button>
                    </td>
                    <td>{subjectText(r)}</td>
                    <td>{r.title}</td>
                    <td>{r.priority}</td>
                    <td>{STATUS_LABEL[r.status]}</td>
                    <td>{r.planned_start ? new Date(r.planned_start).toLocaleDateString() : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </DataState>
        </>
      ) : null}
      {tab === "unit" ? <AsMaintained /> : null}
      {tab === "report" ? <Report /> : null}
    </Page>
  );
}
