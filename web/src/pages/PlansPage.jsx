import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Badge, Breadcrumbs, Button, Drawer, Page, RecordHeader } from "../ui/index.ts";
import { bom, mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { RESOURCE_TYPES, STATUS_LABEL, buildCharacteristicBody, buildNeedBody, buildOperationBody, buildPlanBody, buildStepBody, listQuery, needText, nodeOptions, planActions } from "../plans/model.js";

// Plans: how a product is made. A process plan revision has operations (each at a work centre, with what it needs, its dimensions and its steps); a draft can be
// edited, a released revision is frozen (revise it to change it). The server holds every rule and applies the department rules; this page walks through the
// authoring and shows the server's answer plainly.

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

const Field = ({ label, children, grow }) => (
  <label className={`field ${grow ? "grow" : ""}`}>
    <span>{label}</span>
    {children}
  </label>
);

// ── One operation: what it needs, its dimensions, its steps ──────────────────

function OperationEditor({ plan, op, editable, onChanged }) {
  const needs = op.resources || [];
  const chars = useAsync(() => mes.characteristics(plan.id, op.code), `${plan.id}:${op.code}:c`);
  const steps = useAsync(() => mes.planSteps(plan.id, op.code), `${plan.id}:${op.code}:s`);
  const done = async () => {
    chars.reload();
    steps.reload();
    await onChanged();
  };
  const w = useWrite(done);
  const [need, setNeed] = useState({ resource_type: "OPERATOR", resource: "", skill: "", quantity: "1" });
  const [dim, setDim] = useState({ ref: "", description: "", min: "", max: "", nominal: "", uom: "mm", mandatory: true });
  const [step, setStep] = useState({ text: "", safety: false, mandatory: true, document: "" });
  const [problems, setProblems] = useState([]);
  const check = (built) => {
    setProblems(built.errors || []);
    return !built.errors;
  };
  return (
    <section className="pl-op" aria-label={`Operation ${op.code}`}>
      <h4>
        {op.code} {op.name} <span className="muted">{op.setup_minutes} min setup, {op.run_minutes_per_unit} min per unit{op.inspection_required ? ", inspected" : ""}{op.produces_item ? ", makes the item" : ""}{op.setup_group ? `, setup group ${op.setup_group}` : ""}</span>
      </h4>
      {op.instructions ? <p className="muted">{op.instructions}</p> : null}
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <Errors list={problems} />

      <h5>Needs</h5>
      <ul aria-label={`Needs of ${op.code}`}>
        {needs.map((n) => (
          <li key={n.id}>
            {needText(n)}
            {editable ? (
              <button type="button" className="link" disabled={w.busy} aria-label={`Remove need ${needText(n)} from ${op.code}`} onClick={() => w.run(() => mes.removeOperationResource(plan.id, op.code, n.id), "Removed.")}>
                remove
              </button>
            ) : null}
          </li>
        ))}
        {!needs.length ? <li className="muted">Nothing yet.</li> : null}
      </ul>
      {editable ? (
        <div className="row" role="group" aria-label={`Add a need to ${op.code}`}>
          <Field label="Type">
            <select value={need.resource_type} onChange={(e) => setNeed({ ...need, resource_type: e.target.value })}>
              {RESOURCE_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t.toLowerCase()}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Or a named resource (code)">
            <input value={need.resource} onChange={(e) => setNeed({ ...need, resource: e.target.value })} />
          </Field>
          <Field label="Skill (operator)">
            <input value={need.skill} onChange={(e) => setNeed({ ...need, skill: e.target.value })} />
          </Field>
          <Field label="Quantity">
            <input inputMode="numeric" value={need.quantity} onChange={(e) => setNeed({ ...need, quantity: e.target.value })} />
          </Field>
          <button type="button" className="btn secondary" disabled={w.busy} onClick={() => { const b = buildNeedBody(need); if (check(b)) w.run(() => mes.addOperationResource(plan.id, op.code, b.body), "Need added."); }}>
            Add need
          </button>
        </div>
      ) : null}

      <h5>Dimensions to measure</h5>
      <ul aria-label={`Dimensions of ${op.code}`}>
        {(chars.data?.items || []).map((c) => (
          <li key={c.id}>
            {c.ref} {c.description} {c.min} to {c.max} {c.uom} {c.mandatory ? <span className="badge">required</span> : null}
            {editable ? (
              <button type="button" className="link" disabled={w.busy} aria-label={`Remove dimension ${c.ref}`} onClick={() => w.run(() => mes.deleteCharacteristic(plan.id, op.code, c.id), "Removed.")}>
                remove
              </button>
            ) : null}
          </li>
        ))}
        {!(chars.data?.items || []).length ? <li className="muted">None.</li> : null}
      </ul>
      {editable ? (
        <div className="row" role="group" aria-label={`Add a dimension to ${op.code}`}>
          <Field label="Reference">
            <input value={dim.ref} onChange={(e) => setDim({ ...dim, ref: e.target.value })} />
          </Field>
          <Field label="Lower limit">
            <input inputMode="decimal" value={dim.min} onChange={(e) => setDim({ ...dim, min: e.target.value })} />
          </Field>
          <Field label="Upper limit">
            <input inputMode="decimal" value={dim.max} onChange={(e) => setDim({ ...dim, max: e.target.value })} />
          </Field>
          <Field label="Unit">
            <input value={dim.uom} onChange={(e) => setDim({ ...dim, uom: e.target.value })} />
          </Field>
          <button type="button" className="btn secondary" disabled={w.busy} onClick={() => { const b = buildCharacteristicBody(dim); if (check(b)) w.run(() => mes.addCharacteristic(plan.id, op.code, b.body), "Dimension added.").then((r) => r && setDim({ ...dim, ref: "", min: "", max: "" })); }}>
            Add dimension
          </button>
        </div>
      ) : null}

      <h5>Steps for the operator</h5>
      <ol aria-label={`Steps of ${op.code}`}>
        {(steps.data?.items || []).map((s) => (
          <li key={s.id}>
            {s.safety ? <span className="badge locked">⚠ Safety</span> : null} {s.text} {s.mandatory ? null : <span className="muted">(optional)</span>}
            {s.document ? <span className="muted"> · {s.document.item_number || "document missing"}</span> : null}
            {editable ? (
              <button type="button" className="link" disabled={w.busy} aria-label={`Remove step ${s.seq} of ${op.code}`} onClick={() => w.run(() => mes.deletePlanStep(plan.id, op.code, s.id), "Removed.")}>
                remove
              </button>
            ) : null}
          </li>
        ))}
        {!(steps.data?.items || []).length ? <li className="muted">None.</li> : null}
      </ol>
      {editable ? (
        <div className="row" role="group" aria-label={`Add a step to ${op.code}`}>
          <Field label="Step" grow>
            <input value={step.text} onChange={(e) => setStep({ ...step, text: e.target.value })} />
          </Field>
          <Field label="Document (item number)">
            <input value={step.document} onChange={(e) => setStep({ ...step, document: e.target.value })} />
          </Field>
          <label className="field">
            <span>Safety step</span>
            <input type="checkbox" checked={step.safety} onChange={(e) => setStep({ ...step, safety: e.target.checked })} />
          </label>
          <label className="field">
            <span>Required</span>
            <input type="checkbox" checked={step.mandatory} onChange={(e) => setStep({ ...step, mandatory: e.target.checked })} />
          </label>
          <button type="button" className="btn secondary" disabled={w.busy} onClick={() => { const b = buildStepBody(step); if (check(b)) w.run(() => mes.addPlanStep(plan.id, op.code, b.body), "Step added.").then((r) => r && setStep({ ...step, text: "", document: "" })); }}>
            Add step
          </button>
        </div>
      ) : null}
    </section>
  );
}

// ── One plan ─────────────────────────────────────────────────────────────────

function PlanDetail({ id, onChanged, onOpen }) {
  const plan = useAsync(() => mes.plan(id), String(id));
  const ops = useAsync(() => mes.planOperations(id), String(id));
  const coverage = useAsync(() => mes.planCoverage(id).catch(() => null), String(id));
  const tree = useAsync(() => mes.factoryTree().catch(() => ({ items: [] })), 0);
  const [form, setForm] = useState({ name: "", node_id: "", setup_minutes: "", run_minutes_per_unit: "", instructions: "", inspection_required: false, produces_item: false, setup_group: "" });
  const [problems, setProblems] = useState([]);
  const [assign, setAssign] = useState({});
  const reload = async () => {
    plan.reload();
    ops.reload();
    coverage.reload();
    await onChanged?.();
  };
  const w = useWrite(reload);
  const nodes = useMemo(() => nodeOptions(tree.data?.items), [tree.data]);
  if (plan.status === "loading" && !plan.data) return <p role="status" className="muted">Loading…</p>;
  if (plan.error && !plan.data) return <ErrorNotice error={plan.error} ctx={{ method: "GET" }} />;
  const p = plan.data;
  const can = planActions(p.status);
  const operations = ops.data?.items || [];
  const unassigned = coverage.data?.unassigned || [];
  return (
    <section className="flex flex-col gap-5" aria-label={`Plan ${p.code}`}>
      <RecordHeader
        title={`${p.code} rev ${p.revision}`}
        status={<Badge tone={p.status === "RELEASED" ? "good" : p.status === "OBSOLETE" ? "neutral" : "info"}>{STATUS_LABEL[p.status]}</Badge>}
        meta={
          <span>
            {p.name}
            {p.totals ? ` · ${p.totals.operations ?? operations.length} operations` : ""}
          </span>
        }
        actions={
          <div className="flex flex-wrap gap-2" role="group" aria-label="Plan actions">
            {can.release ? (
              <button type="button" className="btn" disabled={w.busy} onClick={() => w.run(() => mes.planStep(p.id, "release"), "Plan released.")}>
                Release
              </button>
            ) : null}
            {can.revise ? (
              <button type="button" className="btn secondary" disabled={w.busy} onClick={() => w.run(() => mes.planStep(p.id, "revise"), "A new draft revision was made.").then((r) => r?.id && onOpen(r.id))}>
                Revise
              </button>
            ) : null}
            {can.obsolete ? (
              <button type="button" className="btn ghost" disabled={w.busy} onClick={() => w.run(() => mes.planStep(p.id, "obsolete"), "Marked obsolete.")}>
                Mark obsolete
              </button>
            ) : null}
            {can.delete ? (
              <button type="button" className="btn ghost" disabled={w.busy} onClick={() => w.run(() => mes.deletePlan(p.id), "Draft deleted.").then((r) => r && onOpen(null))}>
                Delete draft
              </button>
            ) : null}
          </div>
        }
      >
        {p.description ? <p className="m-0 text-sm text-muted">{p.description}</p> : null}
        {p.revisions?.length > 1 ? (
          <p className="m-0 flex flex-wrap items-center gap-2 text-sm text-muted">
            Revisions:
            {p.revisions.map((r) => (
              <button key={r.id} type="button" className="link" onClick={() => onOpen(r.id)}>
                {r.revision} ({STATUS_LABEL[r.status].toLowerCase()})
              </button>
            ))}
          </p>
        ) : null}
      </RecordHeader>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      {!can.edit ? <p className="muted">A {STATUS_LABEL[p.status].toLowerCase()} revision is frozen. Revise it to change it.</p> : null}

      {coverage.data && coverage.data.total > 0 ? (
        <section className="pb-section" aria-label="MBOM coverage">
          <h4>MBOM coverage</h4>
          <p className="muted">
            {coverage.data.assigned} of {coverage.data.total} MBOM lines are assigned to an operation.
          </p>
          {unassigned.length ? (
            <ul aria-label="Unassigned MBOM lines">
              {unassigned.map((l) => (
                <li key={l.line_id}>
                  {l.find_number} {l.child_object_id} × {l.quantity}
                  {can.edit && operations.length ? (
                    <>
                      {" "}
                      <select aria-label={`Operation for ${l.child_object_id}`} value={assign[l.line_id] || ""} onChange={(e) => setAssign({ ...assign, [l.line_id]: e.target.value })}>
                        <option value="">Assign to…</option>
                        {operations.map((o) => (
                          <option key={o.id} value={o.code}>
                            {o.code}
                          </option>
                        ))}
                      </select>
                      <button type="button" className="btn ghost" disabled={w.busy || !assign[l.line_id]} aria-label={`Assign ${l.child_object_id}`} onClick={() => w.run(() => mes.addOperationMaterial(p.id, assign[l.line_id], { bom_line_id: l.line_id }), "Assigned.")}>
                        Assign
                      </button>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      <h4>Operations</h4>
      <DataState loading={ops.status === "loading"} error={ops.error} hasData={operations.length > 0} noun="operations" emptyTitle="No operations yet" emptyMessage={can.edit ? "Add the first one below." : "This revision has none."}>
        {operations.map((o) => (
          <OperationEditor key={`${o.id}:${p.status}`} plan={p} op={o} editable={can.edit} onChanged={reload} />
        ))}
      </DataState>
      {can.edit ? (
        <section className="sk-form" aria-label="Add an operation">
          <h4>Add an operation</h4>
          <Errors list={problems} />
          <div className="row">
            <Field label="Name" grow>
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Work centre">
              <select value={form.node_id} onChange={(e) => setForm({ ...form, node_id: e.target.value })}>
                <option value="">Choose…</option>
                {nodes.filter((n) => n.workCentre).map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label.trim()}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Setup minutes">
              <input inputMode="decimal" value={form.setup_minutes} onChange={(e) => setForm({ ...form, setup_minutes: e.target.value })} />
            </Field>
            <Field label="Run minutes per unit">
              <input inputMode="decimal" value={form.run_minutes_per_unit} onChange={(e) => setForm({ ...form, run_minutes_per_unit: e.target.value })} />
            </Field>
            <Field label="Setup group">
              <input value={form.setup_group} onChange={(e) => setForm({ ...form, setup_group: e.target.value })} placeholder="for changeover times" />
            </Field>
          </div>
          <div className="row">
            <Field label="Instructions" grow>
              <input value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} />
            </Field>
            <label className="field">
              <span>Inspection required</span>
              <input type="checkbox" checked={form.inspection_required} onChange={(e) => setForm({ ...form, inspection_required: e.target.checked })} />
            </label>
            <label className="field">
              <span>Makes the item</span>
              <input type="checkbox" checked={form.produces_item} onChange={(e) => setForm({ ...form, produces_item: e.target.checked })} />
            </label>
            <button
              type="button"
              className="btn secondary"
              disabled={w.busy}
              onClick={async () => {
                const built = buildOperationBody(form);
                setProblems(built.errors || []);
                if (built.errors) return;
                if (await w.run(() => mes.addOperation(p.id, built.body), "Operation added.")) setForm({ ...form, name: "", instructions: "", setup_minutes: "", run_minutes_per_unit: "" });
              }}
            >
              Add operation
            </button>
          </div>
        </section>
      ) : null}
    </section>
  );
}

// ── The list ─────────────────────────────────────────────────────────────────

export default function PlansPage() {
  const [filters, setFilters] = useState({ status: "", q: "", latest: true });
  const query = listQuery(filters);
  const list = useAsync(() => mes.plans(query), query);
  const [params, setParams] = useSearchParams();
  const open = params.get("plan") ? Number(params.get("plan")) : null;
  const setOpen = (id) => setParams(id ? { plan: String(id) } : {});
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ code: "", name: "", item: "", mbom_revision_id: "", description: "" });
  const [problems, setProblems] = useState([]);
  // the manufacturing bills a plan can use, by their number and name (the plan stores the bill's current revision)
  const [bills, setBills] = useState(null);
  useEffect(() => {
    if (!creating || bills) return;
    bom.boms("?bom_type=MBOM&page_size=200").then((r) => setBills(r?.items ?? [])).catch(() => setBills([]));
  }, [creating, bills]);
  const setItem = (item) => {
    // the bill named after the item (MBOM-<item>) is picked for it, unless one is chosen already
    const match = (bills ?? []).find((b) => b.bom_number?.toUpperCase() === `MBOM-${item.trim().toUpperCase()}` && b.current_revision_id);
    setForm((f) => ({ ...f, item, mbom_revision_id: f.mbom_revision_id || !match ? f.mbom_revision_id : String(match.current_revision_id) }));
  };
  const w = useWrite((created) => {
    list.reload();
    if (created?.id) {
      setCreating(false);
      setOpen(created.id);
    }
  });
  const items = list.data?.items || [];
  if (open) {
    const code = items.find((p) => p.id === open)?.code;
    return (
      <Page>
        <Breadcrumbs items={[{ label: "Plans", onClick: () => setOpen(null) }, { label: code || "Plan" }]} />
        <PlanDetail key={open} id={open} onChanged={list.reload} onOpen={setOpen} />
      </Page>
    );
  }
  return (
    <Page title="Plans" subtitle="How each product is made: operations, what they need, what to measure and the steps for the operator." actions={<Button onClick={() => setCreating(true)}>New plan</Button>}>
      <Drawer open={creating} onClose={() => setCreating(false)} title="Start a process plan" className="legacy-surface">
      <section className="flex flex-col gap-1" aria-label="New plan">
        <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
        <div className="flex flex-col">
          <Field label="Code">
            <input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
          </Field>
          <Field label="Name" grow>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Item it makes (item number)">
            <input value={form.item} onChange={(e) => setItem(e.target.value)} />
          </Field>
          <Field label="Manufacturing bill (BOM)">
            <select value={form.mbom_revision_id} onChange={(e) => setForm({ ...form, mbom_revision_id: e.target.value })}>
              <option value="">{bills === null ? "Loading the bills…" : "None yet (add it later)"}</option>
              {(bills ?? []).filter((b) => b.current_revision_id).map((b) => <option key={b.id} value={String(b.current_revision_id)}>{`${b.bom_number} · ${b.name}`}</option>)}
            </select>
          </Field>
          <button
            type="button"
            className="btn self-start"
            disabled={w.busy}
            onClick={async () => {
              const built = buildPlanBody(form);
              setProblems(built.errors || []);
              if (built.errors) return;
              if (await w.run(() => mes.createPlan(built.body), "Plan started.")) setForm({ code: "", name: "", item: "", mbom_revision_id: "", description: "" });
            }}
          >
            Start plan
          </button>
        </div>
        <Errors list={problems} />
      </section>
      </Drawer>
      <div className="row">
        <Field label="Status">
          <select value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">All</option>
            {Object.entries(STATUS_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Search plans">
          <input type="search" value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} />
        </Field>
        <label className="flex h-10 items-center gap-2 text-sm">
          <input type="checkbox" checked={filters.latest} onChange={(e) => setFilters({ ...filters, latest: e.target.checked })} />
          Latest revision only
        </label>
      </div>
      <DataState loading={list.status === "loading"} error={list.error} hasData={items.length > 0} isFiltered={Boolean(filters.status || filters.q.trim())} noun="plans" emptyTitle="No process plans" emptyMessage="Use New plan to start one.">
        <table aria-label="Process plans">
          <thead>
            <tr><th>Plan</th><th>Revision</th><th>Name</th><th>Status</th></tr>
          </thead>
          <tbody>
            {items.map((p) => (
              <tr key={p.id}>
                <td>
                  <button type="button" className="link" onClick={() => setOpen(p.id)}>
                    {p.code}
                  </button>
                </td>
                <td>{p.revision}</td>
                <td>{p.name}</td>
                <td>{STATUS_LABEL[p.status]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataState>
    </Page>
  );
}
