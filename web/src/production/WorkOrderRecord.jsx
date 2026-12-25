import React, { useEffect, useState } from "react";
import { mes } from "../api.js";
import { formatError } from "../errors.js";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { Badge, Banner, Breadcrumbs, Button, Field, Input, KeyValues, MenuButton, RecordHeader, Section, Select, Steps, Tabs, TabsContent, TabsList, TabsTrigger, Textarea } from "../ui/index.ts";
import { AS_BUILT_LABEL, CHECK_LABEL, DOCUMENT_KINDS, PHASE_LABEL, discrepancyLabel, documentBody, headerChange, minutesLabel, orderActions, statusLabel, whenLabel } from "./model.js";
import { AS_BUILT_BADGE, CHECK_BADGE, WO_TONE } from "./workOrderTones.js";

// One work order on its own page: release or cancel in the header, the routing as steps, then tabs for the operations, who did what,
// materials against the MBOM, what it made, documents and non-conformances, with the order's details beside them.
// Each part loads on its own, so one the user may not see (or one that fails) does not hide the others.

function useSection(loader, key) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  useEffect(() => {
    let live = true;
    setState({ status: "loading", data: null, error: null });
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}

/** A section whose data loads on its own: loading, refused or failed, then the content. */
function Part({ title, state, noun, actions, children }) {
  return (
    <Section title={title} actions={actions} aria-label={title}>
      {state.status === "loading" ? <p className="m-0 text-sm text-muted">Loading {noun}…</p> : null}
      {state.status === "error" ? (
        <p className="m-0 text-sm text-muted">{state.error?.status === 403 ? `You may not see ${noun}.` : state.error?.status === 404 ? `No ${noun} here.` : formatError(state.error, { method: "GET" })}</p>
      ) : null}
      {state.status === "ready" ? children(state.data) : null}
    </Section>
  );
}

const Empty = ({ children }) => <p className="m-0 text-sm text-muted">{children}</p>;

export default function WorkOrderRecord({ number, onBack, onChanged = () => {} }) {
  const feedback = useFeedback();
  const [saved, setSaved] = useState(0);
  const [tab, setTab] = useState("operations");
  const order = useSection(() => mes.workOrder(number), `${number}:${saved}`);
  const runs = useSection(() => mes.executions(`?work_order=${encodeURIComponent(number)}&pageSize=100`), number);
  const made = useSection(() => mes.identities(number), number);
  const built = useSection(() => mes.asBuilt(number), number);
  const ncs = useSection(() => mes.nonConformances(number), number);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const wo = order.data;

  const crumbs = <Breadcrumbs items={[{ label: "Production" }, { label: "Work orders", onClick: onBack }, { label: number }]} />;
  if (order.status === "loading" && !wo) return <div className="flex flex-col gap-4">{crumbs}<p className="text-muted">Loading the work order…</p></div>;
  if (order.status === "error") return <div className="flex flex-col gap-4">{crumbs}<Banner tone="alert" title="This work order could not be opened.">{formatError(order.error, { method: "GET" })} <Button size="small" variant="secondary" onClick={() => setSaved((n) => n + 1)}>Try again</Button></Banner></div>;

  const can = orderActions(wo.status);
  const step = async (name, body, message) => {
    setBusy(true);
    setError("");
    try {
      await mes.workOrderStep(wo.number, name, body);
      feedback.success(message);
      setCancelling(false);
      setReason("");
      setSaved((n) => n + 1);
      onChanged();
    } catch (e) {
      setError(formatError(e, { method: "POST" }));
    } finally {
      setBusy(false);
    }
  };

  const today = new Date().toISOString().slice(0, 10);
  const overdue = wo.due_date && wo.due_date < today && !["COMPLETED", "CANCELLED"].includes(wo.status);
  const ops = wo.operations || [];
  const routing = ops.map((o) => ({
    label: `${o.code} ${o.name || ""}`.trim(),
    state: ["COMPLETED", "SKIPPED"].includes(o.status) ? "done" : o.status === "IN_PROGRESS" ? "current" : "todo",
    hint: o.status === "SKIPPED" ? "Skipped" : o.planned_start ? whenLabel(o.planned_start).slice(5) : undefined,
  }));
  const done = ops.filter((o) => ["COMPLETED", "SKIPPED"].includes(o.status)).length;

  return (
    <div className="flex flex-col gap-4">
      {crumbs}
      <RecordHeader
        title={wo.name || wo.number}
        status={<span className="flex gap-2"><Badge tone={WO_TONE[wo.status] || "neutral"}>{statusLabel(wo.status)}</Badge>{overdue ? <Badge tone="alert">Overdue</Badge> : null}</span>}
        meta={<>{wo.number} · {wo.quantity} {wo.uom}{wo.due_date ? ` · due ${wo.due_date}` : ""}{wo.plan ? ` · plan ${wo.plan.code} rev ${wo.plan.revision}` : ""}</>}
        actions={<>
          {can.release && mes.workOrderStep ? <Button size="small" disabled={busy} onClick={() => step("release", {}, "Released to the floor.")}>Release to the floor</Button> : null}
          {can.cancel && mes.workOrderStep ? <MenuButton label="More" items={[{ label: "Cancel work order", hint: "Needs a reason", onSelect: () => setCancelling(true) }]} /> : null}
        </>}
      >
        {routing.length ? <Steps label="Routing" steps={routing} /> : null}
        {cancelling ? (
          <div className="flex max-w-xl flex-col gap-2 rounded-ui border border-solid border-border bg-surface-2 p-3">
            <Field label="Why cancel it?"><Textarea value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>
            <div className="flex gap-2">
              <Button size="small" variant="danger" disabled={busy || !reason.trim()} onClick={() => step("cancel", { reason: reason.trim() }, "Work order cancelled.")}>Cancel work order</Button>
              <Button size="small" variant="secondary" onClick={() => { setCancelling(false); setReason(""); }}>Back</Button>
            </div>
          </div>
        ) : null}
      </RecordHeader>
      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      {wo.status === "DRAFT" ? <Banner tone="info">A draft is not on the floor yet. Release it when the plan and dates are right.</Banner> : null}

      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-[999_1_560px]">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList aria-label="Work order sections">
              <TabsTrigger value="operations">Operations ({ops.length})</TabsTrigger>
              <TabsTrigger value="work">Who did what</TabsTrigger>
              <TabsTrigger value="materials">Materials</TabsTrigger>
              <TabsTrigger value="output">What it made</TabsTrigger>
              <TabsTrigger value="documents">Documents</TabsTrigger>
              <TabsTrigger value="quality">Non-conformances</TabsTrigger>
            </TabsList>

            <TabsContent value="operations">
              <Section title="Operations" aria-label="Operations">
                {ops.length ? (
                  <div className="overflow-x-auto">
                    <table>
                      <thead><tr><th>Operation</th><th>Status</th><th>Planned</th><th className="text-right">Planned time</th></tr></thead>
                      <tbody>
                        {ops.map((o) => (
                          <tr key={o.code}>
                            <td><span className="font-semibold">{o.code}</span> {o.name}</td>
                            <td><Badge size="small" tone={WO_TONE[o.status] || "neutral"}>{statusLabel(o.status)}</Badge></td>
                            <td className="text-sm">{o.planned_start ? `${whenLabel(o.planned_start)} to ${whenLabel(o.planned_end)}` : <span className="text-muted">Not scheduled</span>}</td>
                            <td className="text-right tabular-nums">{minutesLabel(o.planned_minutes)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <Empty>This order has no operations.</Empty>}
              </Section>
            </TabsContent>

            <TabsContent value="work">
              <Part title="Who did what" state={runs} noun="executions">
                {(data) => (data.items?.length ? (
                  <div className="overflow-x-auto">
                    <table>
                      <thead><tr><th>Operation</th><th>Operator</th><th>Started</th><th>Run time</th><th className="text-right">Accepted</th><th className="text-right">Rejected</th></tr></thead>
                      <tbody>
                        {data.items.map((e) => (
                          <tr key={e.id}>
                            <td className="font-semibold">{e.operation}</td>
                            <td>{e.operator?.name || e.operator?.username}</td>
                            <td className="tabular-nums text-sm">{whenLabel(e.started_at)}{e.time_source === "MANUAL" ? <Badge size="small" tone="neutral" className="ml-1">entered by hand</Badge> : null}</td>
                            <td className="text-sm">{e.duration}{e.status === "OPEN" ? <Badge size="small" tone="info" className="ml-1">running</Badge> : null}</td>
                            <td className="text-right tabular-nums">{e.qty_accepted ?? ""}</td>
                            <td className="text-right tabular-nums">{e.qty_rejected ? <span className="font-semibold text-danger">{e.qty_rejected}</span> : e.qty_rejected ?? ""}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <Empty>Nothing has been done on this order yet.</Empty>)}
              </Part>
            </TabsContent>

            <TabsContent value="materials">
              <div className="flex flex-col gap-4">
                <Part title="As built against the MBOM" state={built} noun="the as-built record">
                  {(data) => (data.lines?.length ? (
                    <>
                      <div className="overflow-x-auto">
                        <table>
                          <thead><tr><th>Item</th><th className="text-right">Needed</th><th className="text-right">Used</th><th /></tr></thead>
                          <tbody>
                            {data.lines.map((l) => (
                              <tr key={`${l.find_number}-${l.item}`}>
                                <td className="font-semibold">{l.item}</td>
                                <td className="text-right tabular-nums">{l.required} {l.uom}</td>
                                <td className="text-right tabular-nums">{l.consumed}{l.sources?.length ? <span className="block text-xs text-muted">{l.sources.map((s) => s.lot || s.serial).join(", ")}</span> : null}</td>
                                <td><Badge size="small" tone={AS_BUILT_BADGE[l.status] || "neutral"}>{AS_BUILT_LABEL[l.status] || l.status}</Badge></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {data.not_in_mbom?.length ? <Banner tone="attention">Not in the MBOM: {data.not_in_mbom.map((x) => `${x.item} × ${x.consumed}`).join(", ")}</Banner> : null}
                    </>
                  ) : <Empty>This order has no MBOM lines to compare.</Empty>)}
                </Part>
                <ConfigurationCheck number={number} />
              </div>
            </TabsContent>

            <TabsContent value="output">
              <Part title="What it made" state={made} noun="serial numbers and lots">
                {(data) => (data.serials?.length || data.lots?.length ? (
                  <div className="flex flex-col gap-3">
                    {data.serials.length ? (
                      <div>
                        <h4 className="m-0 mb-2 text-sm font-semibold">Serial numbers ({data.serials.length})</h4>
                        <ul className="m-0 flex list-none flex-wrap gap-2 p-0">{data.serials.map((s) => <li key={s.serial_number}><Badge size="small" tone="neutral">{s.serial_number} · {statusLabel(s.status)}</Badge></li>)}</ul>
                      </div>
                    ) : null}
                    {data.lots.length ? (
                      <div>
                        <h4 className="m-0 mb-2 text-sm font-semibold">Lots</h4>
                        <ul className="m-0 list-none p-0 text-sm">{data.lots.map((l) => <li key={l.lot_number}><span className="font-semibold">{l.lot_number}</span>: {l.quantity_remaining} of {l.quantity_initial} left</li>)}</ul>
                      </div>
                    ) : null}
                  </div>
                ) : <Empty>No serial numbers or lots recorded.</Empty>)}
              </Part>
            </TabsContent>

            <TabsContent value="documents"><Documents number={number} /></TabsContent>

            <TabsContent value="quality">
              <Part title="Non-conformances" state={ncs} noun="non-conformances">
                {(data) => (data.items?.length ? (
                  <ul className="m-0 flex list-none flex-col gap-2 p-0">
                    {data.items.map((n) => (
                      <li key={n.issue_code} className="flex items-center gap-2 text-sm"><span className="font-semibold">{n.issue_code}</span> {n.title || "Non-conformance"} <Badge size="small" tone="alert">{statusLabel(n.status || "OPEN")}</Badge></li>
                    ))}
                  </ul>
                ) : <Empty>None raised.</Empty>)}
              </Part>
            </TabsContent>
          </Tabs>
        </div>

        <aside className="grid min-w-0 flex-[1_1_300px] content-start gap-4 sm:grid-cols-2 xl:max-w-sm xl:grid-cols-1">
          <Section title="Progress">
            <div className="flex items-baseline gap-2">
              <span className="text-3xl font-semibold tabular-nums">{done}</span>
              <span className="text-sm text-muted">of {ops.length} operations done</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-label={`${wo.number} progress`} aria-valuenow={ops.length ? Math.round((done / ops.length) * 100) : 0} aria-valuemin={0} aria-valuemax={100}>
              <span className="block h-full bg-accent" style={{ width: `${ops.length ? (done / ops.length) * 100 : 0}%` }} />
            </div>
          </Section>
          {mes.updateWorkOrder ? <Details key={`${wo.customer}|${wo.start_date}|${wo.end_date}`} wo={wo} onSaved={() => setSaved((n) => n + 1)} /> : null}
        </aside>
      </div>
    </div>
  );
}

// Who the order is for, its planned dates and its phase; editable by those who may change the work order.
function Details({ wo, onSaved }) {
  const feedback = useFeedback();
  const [form, setForm] = useState({ customer: wo.customer || "", start_date: wo.start_date || "", end_date: wo.end_date || "" });
  const [problems, setProblems] = useState([]);
  const [busy, setBusy] = useState(false);
  const dirty = form.customer !== (wo.customer || "") || form.start_date !== (wo.start_date || "") || form.end_date !== (wo.end_date || "");
  const save = async () => {
    const built = headerChange(form, wo);
    setProblems(built.errors || []);
    if (built.errors) return;
    setBusy(true);
    try {
      await mes.updateWorkOrder(wo.number, built.body);
      feedback.success("Details saved.");
      onSaved();
    } catch (e) {
      setProblems([formatError(e, { method: "PATCH" })]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Details" aria-label="Header">
      <KeyValues columns={1} items={[
        { label: "Phase", value: wo.phase ? PHASE_LABEL[wo.phase] || wo.phase : "Not set" },
        { label: "Project manager", value: wo.project_manager?.name || "None" },
        ...(wo.reference ? [{ label: "Customer reference", value: wo.reference }] : []),
        ...(wo.priority ? [{ label: "Priority", value: `${wo.priority} (1 is most urgent)` }] : []),
      ]} />
      <Field label="Customer"><Input value={form.customer} onChange={(e) => setForm({ ...form, customer: e.target.value })} /></Field>
      <div className="grid grid-cols-1 gap-2">
        <Field label="Start date"><Input type="date" value={form.start_date} onChange={(e) => setForm({ ...form, start_date: e.target.value })} /></Field>
        <Field label="End date"><Input type="date" value={form.end_date} onChange={(e) => setForm({ ...form, end_date: e.target.value })} /></Field>
      </div>
      {problems.length ? <ul role="alert" className="m-0 pl-5 text-sm text-danger">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
      {dirty ? (
        <div className="flex gap-2">
          <Button size="small" disabled={busy} onClick={save}>Save details</Button>
          <Button size="small" variant="secondary" onClick={() => { setForm({ customer: wo.customer || "", start_date: wo.start_date || "", end_date: wo.end_date || "" }); setProblems([]); }}>Discard</Button>
        </div>
      ) : null}
    </Section>
  );
}

// The drawings and specifications of the order: links to PDM documents.
function Documents({ number }) {
  const feedback = useFeedback();
  const [nonce, setNonce] = useState(0);
  const docs = useSection(() => mes.workOrderDocuments?.(number), `${number}:${nonce}`);
  const [form, setForm] = useState({ document: "", kind: "DRAWING", note: "" });
  const [problems, setProblems] = useState([]);
  const [busy, setBusy] = useState(false);
  const act = async (fn, message) => {
    setBusy(true);
    setProblems([]);
    try {
      await fn();
      feedback.success(message);
      setNonce((n) => n + 1);
      return true;
    } catch (e) {
      setProblems([formatError(e, { method: "POST" })]);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <Part title="Documents" state={docs} noun="documents">
      {(data) => (
        <>
          {data?.items?.length ? (
            <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Attached documents">
              {data.items.map((d) => (
                <li key={d.id} className="flex items-center justify-between gap-3 border-0 border-b border-solid border-border pb-2 text-sm">
                  <span>
                    <span className="font-semibold">{d.item_number}</span> {d.name}
                    <span className="block text-xs text-muted">{DOCUMENT_KINDS.find(([k]) => k === d.kind)?.[1] || d.kind}{d.note ? ` · ${d.note}` : ""}{d.missing ? " · no longer a document" : ""}</span>
                  </span>
                  <button type="button" className="btn ghost" disabled={busy} aria-label={`Remove ${d.item_number}`} onClick={() => act(() => mes.removeWorkOrderDocument(number, d.id), "Document removed.")}>Remove</button>
                </li>
              ))}
            </ul>
          ) : <Empty>No drawings or specifications attached.</Empty>}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Document item number"><Input value={form.document} onChange={(e) => setForm({ ...form, document: e.target.value })} /></Field>
            <Field label="Kind">
              <Select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                {DOCUMENT_KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
              </Select>
            </Field>
            <Field label="Note"><Input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></Field>
          </div>
          {problems.length ? <ul role="alert" className="m-0 pl-5 text-sm text-danger">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
          <Button size="small" variant="secondary" className="self-start" disabled={busy} onClick={async () => {
            const built = documentBody(form);
            if (built.errors) return setProblems(built.errors);
            if (await act(() => mes.addWorkOrderDocument(number, built.body), "Document attached.")) setForm({ ...form, document: "", note: "" });
          }}>Attach</Button>
        </>
      )}
    </Part>
  );
}

// The configuration check: what was built against the MBOM and its approved substitutions, as a verdict. Insufficient data is shown as such, never as a pass.
function ConfigurationCheck({ number }) {
  const feedback = useFeedback();
  const [nonce, setNonce] = useState(0);
  const check = useSection(() => mes.configurationCheck?.(number), `${number}:${nonce}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const raise = async () => {
    setBusy(true);
    setError("");
    try {
      await mes.raiseConfigurationNc(number, {});
      feedback.success("Non-conformance raised.");
      setNonce((n) => n + 1);
    } catch (e) {
      setError(formatError(e, { method: "POST" }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Part title="Configuration check" state={check} noun="the configuration check">
      {(data) => (data?.verdict ? (
        <>
          <p className="m-0 flex flex-wrap items-center gap-2 text-sm"><Badge tone={CHECK_BADGE[data.verdict] || "neutral"}>{CHECK_LABEL[data.verdict] || data.verdict}</Badge> {data.message}</p>
          {data.discrepancies?.length ? <ul className="m-0 pl-5 text-sm" aria-label="Discrepancies">{data.discrepancies.map((d) => <li key={`${d.kind}-${d.item}`}>{discrepancyLabel(d)}</li>)}</ul> : null}
          {data.non_conformances?.length ? <p className="m-0 text-sm text-muted">Raised: {data.non_conformances.map((n) => `${n.code} (${n.status})`).join(", ")}</p> : null}
          {error ? <Banner tone="alert">{error}</Banner> : null}
          {data.verdict === "DISCREPANCIES" ? <Button size="small" variant="secondary" className="self-start" disabled={busy} onClick={raise}>Raise a non-conformance</Button> : null}
        </>
      ) : <Empty>No configuration check available.</Empty>)}
    </Part>
  );
}
