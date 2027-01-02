import React, { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { change } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import DecisionReasonDialog from "../components/DecisionReasonDialog.jsx";
import AiChangeRequestProposer from "../components/AiChangeRequestProposer.jsx";
import AiHealthPanel from "../components/AiHealthPanel.jsx";
import usePropertyColumns from "../components/usePropertyColumns.jsx";
import useWorkflowSteps from "../components/useWorkflowSteps.js";
import ChangeWorkflowDesigner from "../components/ChangeWorkflowDesigner.jsx";
import StepApprovals from "../components/StepApprovals.jsx";
import ChangeList from "../change/ChangeList.jsx";
import ChangeRecord from "../change/ChangeRecord.jsx";
import { CLOSED_KINDS, DEFAULT_VOCAB, EMPTY_NOTICE, EMPTY_ORDER, EMPTY_REQUEST, KINDS, LIST_VIEWS, VIEWS, kindOfView, words } from "../change/changeModel.js";
import { Banner, Breadcrumbs, Button, Drawer, Field, Input, Page, SavedViews, Section, Select, Textarea, useNotice } from "../ui/index.ts";

// Engineering change: requests (ECR) become orders (ECO), which are released and announced with notices (ECN). The address says
// what shows, so a record can be linked to:
//   ?view=orders         a list (requests, orders, notices), or the workflows and settings
//   ?ecr= / ?eco= / ?ecn=  one record, by its reference
//   ?new=request         the side panel for a new request (order, notice)
// The steps on a record come from the customer's own workflow; the server enforces roles, the board's separation of duties and
// any second-person approval.

export default function ChangeManagementPage() {
  const [params, setParams] = useSearchParams();
  const { notice, show, clear } = useNotice();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);

  const [meta, setMeta] = useState(null);
  const [configuration, setConfiguration] = useState({});
  const [requests, setRequests] = useState([]);
  const [orders, setOrders] = useState([]);
  const [notices, setNotices] = useState([]);
  const [fetched, setFetched] = useState(null); // a record opened by link that is not in the loaded lists
  const [version, setVersion] = useState(0);

  const [pendingStep, setPendingStep] = useState(null);
  const [approvalsVersion, setApprovalsVersion] = useState(0);
  const steppers = { request: useWorkflowSteps("request"), order: useWorkflowSteps("order"), notice: useWorkflowSteps("notice") };
  const columns = {
    request: usePropertyColumns("change_request", requests),
    order: usePropertyColumns("change_order", orders),
    notice: usePropertyColumns("change_notice", notices),
  };

  const requestedView = params.get("view");
  const view = VIEWS.some((v) => v.key === requestedView) ? requestedView : "requests";
  const open = Object.keys(KINDS).map((k) => ({ kind: k, ref: params.get(KINDS[k].param) })).find((o) => o.ref) || null;
  const creating = ["request", "order", "notice"].includes(params.get("new")) ? params.get("new") : null;
  const vocab = { ...DEFAULT_VOCAB, ...(meta?.vocabulary || {}) };

  // refresh() runs after every action, so it leaves `error` alone: clearing it here would hide a refusal the moment it appeared.
  const refresh = useCallback(async () => {
    setLoadError(null);
    setLoading(true);
    try {
      const [met, cfg, rq, ord, nt] = await Promise.all([
        change.meta(),
        change.configuration(),
        change.requests("?page_size=100"),
        change.orders("?page_size=100"),
        change.notices("?page_size=100"),
      ]);
      setMeta(met);
      setConfiguration(cfg || {});
      setRequests(rq.items || []);
      setOrders(ord.items || []);
      setNotices(nt.items || []);
      setVersion((v) => v + 1);
    } catch (err) {
      setLoadError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  const go = useCallback((next = {}, nextView = view) => {
    const p = new URLSearchParams();
    if (nextView !== "requests") p.set("view", nextView);
    Object.entries(next).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
    setParams(p);
  }, [view, setParams]);

  const rowsOf = { request: requests, order: orders, notice: notices };
  const entry = open ? rowsOf[open.kind].find((e) => KINDS[open.kind].ref(e) === open.ref) || (fetched?.ref === open.ref ? fetched.entry : null) : null;

  // A link to a record that is not among the loaded ones (an old, closed one) is fetched on its own.
  useEffect(() => {
    if (!open || loading || entry) return;
    const get = { request: change.request, order: change.order, notice: change.notice }[open.kind];
    Promise.resolve().then(() => get(open.ref)).then((e) => setFetched({ ref: open.ref, entry: e })).catch((err) => setFetched({ ref: open.ref, error: err }));
  }, [open?.kind, open?.ref, loading, entry]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(action, message) {
    setBusy(true);
    setError("");
    clear();
    try {
      const result = await action();
      if (message) show(message);
      return result;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const openRecord = (kind, e) => go({ [KINDS[kind].param]: KINDS[kind].ref(e) }, KINDS[kind].view);

  async function performStep(kind, e, step, reason) {
    const number = KINDS[kind].number(e);
    const body = { reason: reason || undefined };
    if (kind === "request" && step.to_kind === "done") body.promote = { title: `ECO: ${e.title}`, description: e.description };
    const result = await change.takeStep(kind, KINDS[kind].ref(e), step.code, body);
    setError("");
    if (result?.pending_approval) {
      show(`${number}: “${step.label}” is waiting for approval by ${step.approval_roles.join(" or ")}.`);
    } else {
      const warned = (result?.warnings || []).map((w) => w.message);
      show(`${number}: ${step.label} done.${warned.length ? ` Warning: ${warned.join(" ")}` : ""}`);
    }
    await refresh();
    Object.values(steppers).forEach((s) => s.reload());
    setApprovalsVersion((v) => v + 1);
    if (kind === "request" && result?.order) openRecord("order", result.order);
  }

  function takeStep(kind, e, step) {
    if (step.requires_reason || step.is_skip) {
      setPendingStep({ kind, entry: e, step });
      return;
    }
    run(() => performStep(kind, e, step, ""));
  }

  async function create(kind, body) {
    const call = { request: change.createRequest, order: change.createOrder, notice: change.createNotice }[kind];
    const result = await run(() => call(body), `${KINDS[kind].noun.charAt(0).toUpperCase()}${KINDS[kind].noun.slice(1)} created.`);
    if (!result) return false;
    await refresh();
    if (KINDS[kind].ref(result)) openRecord(kind, result);
    else go({}, KINDS[kind].view);
    return true;
  }

  async function saveConfig(key, value) {
    let parsed = value;
    try { parsed = JSON.parse(value); } catch { parsed = value; }
    await run(() => change.setConfiguration(key, parsed), `Setting “${key}” saved.`);
    await refresh();
  }

  async function seedDemo() {
    await run(() => change.seed(), "Example request, order and notice added.");
    await refresh();
  }

  const listKind = LIST_VIEWS.includes(view) ? kindOfView(view) : null;
  const newKind = creating || null;
  const released = orders.filter((o) => o.status_kind === "released");

  let body;
  if (open) {
    body = entry ? (
      <ChangeRecord
        key={`${open.kind}:${open.ref}`}
        kind={open.kind}
        entry={entry}
        stepper={steppers[open.kind]}
        busy={busy}
        onStep={takeStep}
        onBack={() => go({}, KINDS[open.kind].view)}
        onOpenOrder={(o) => openRecord("order", o)}
        onOpenNotice={(n) => openRecord("notice", n)}
        onNewNotice={(o) => go({ new: "notice", order: String(o.id) }, "notices")}
        onPropertiesSaved={() => { columns[open.kind].reload(); refresh(); }}
        vocab={vocab}
        orders={orders}
        notices={notices}
        version={version}
      />
    ) : fetched?.ref === open.ref && fetched.error ? (
      <div className="flex flex-col gap-4">
        <Breadcrumbs items={[{ label: "Engineering" }, { label: KINDS[open.kind].plural, onClick: () => go({}, KINDS[open.kind].view) }, { label: open.ref }]} />
        <ErrorNotice error={fetched.error} ctx={{ method: "GET" }} onRetry={() => { setFetched(null); refresh(); }} />
      </div>
    ) : loadError ? null : <p className="text-muted">Loading {KINDS[open.kind].noun}…</p>;
  } else {
    body = (
      <>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="m-0 text-2xl font-semibold">Change management</h1>
            <p className="m-0 mt-1 text-sm text-muted">Raise a request, turn it into an order with the items it changes, release it, then tell everyone with a notice.</p>
          </div>
          {listKind && (listKind !== "notice" || released.length) ? <Button onClick={() => go({ new: listKind })}>New {KINDS[listKind].noun}</Button> : null}
        </div>
        <SavedViews
          label="Change views"
          views={VIEWS.map((v) => (LIST_VIEWS.includes(v.key) && !loading && !loadError ? { ...v, label: `${v.label} ${rowsOf[kindOfView(v.key)].filter((e) => !CLOSED_KINDS.includes(e.status_kind)).length}` } : v))}
          value={view}
          onChange={(v) => go({}, v)}
        />
        {listKind ? (
          <ChangeList
            kind={listKind}
            rows={rowsOf[listKind]}
            loading={loading}
            error={loadError}
            onRetry={refresh}
            onOpen={(e) => openRecord(listKind, e)}
            onNew={listKind !== "notice" || released.length ? () => go({ new: listKind }) : null}
            propertyColumns={columns[listKind]}
            orders={orders}
          />
        ) : null}
        {view === "workflows" ? <ChangeWorkflowDesigner onPublished={() => Object.values(steppers).forEach((s) => s.reload())} /> : null}
        {view === "settings" ? <Settings configuration={configuration} onSave={saveConfig} onSeed={seedDemo} busy={busy} onAiApplied={refresh} /> : null}
      </>
    );
  }

  return (
    <Page>
      {notice ? <Banner tone="good" onClose={clear}>{notice}</Banner> : null}
      {error ? <Banner tone="alert" onClose={() => setError("")}>{error}</Banner> : null}
      {loadError && (open || !listKind) ? <ErrorNotice error={loadError} ctx={{ method: "GET" }} onRetry={refresh} /> : null}
      <StepApprovals version={approvalsVersion} onDecided={() => { refresh(); Object.values(steppers).forEach((s) => s.reload()); }} />
      {body}

      <Drawer open={Boolean(newKind)} onClose={() => go({})} title={newKind ? `New ${KINDS[newKind].noun}` : ""}>
        {newKind === "request" ? <RequestForm vocab={vocab} busy={busy} onCancel={() => go({})} onCreate={(b) => create("request", b)} onAiApplied={refresh} /> : null}
        {newKind === "order" ? <OrderForm vocab={vocab} busy={busy} onCancel={() => go({})} onCreate={(b) => create("order", b)} /> : null}
        {newKind === "notice" ? <NoticeForm released={released} preset={params.get("order") || ""} busy={busy} onCancel={() => go({})} onCreate={(b) => create("notice", b)} /> : null}
      </Drawer>

      {pendingStep ? (
        <DecisionReasonDialog
          title={`${pendingStep.step.label}?`}
          subject={`${KINDS[pendingStep.kind].number(pendingStep.entry)} - ${pendingStep.entry.title}`}
          help={
            pendingStep.step.is_skip
              ? `This skips: ${pendingStep.step.skips.join(", ")}. The skip, who did it and why is kept in the change history.${pendingStep.step.approval_roles.length ? ` It also needs a second person (${pendingStep.step.approval_roles.join(" or ")}) to approve it before anything changes.` : ""}`
              : "Say why. The reason is kept in the change history."
          }
          confirmLabel={pendingStep.step.label}
          onSubmit={async (reason) => {
            // A refusal throws to the dialog, which shows the server's explanation and keeps what was typed.
            await performStep(pendingStep.kind, pendingStep.entry, pendingStep.step, reason);
            setPendingStep(null);
          }}
          onCancel={() => setPendingStep(null)}
        />
      ) : null}
    </Page>
  );
}

function Actions({ busy, disabled, label, onCancel }) {
  return (
    <div className="flex gap-2">
      <Button type="submit" disabled={busy || disabled}>{label}</Button>
      <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
    </div>
  );
}

function RequestForm({ vocab, busy, onCancel, onCreate, onAiApplied }) {
  const [form, setForm] = useState(EMPTY_REQUEST);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  return (
    <div className="flex flex-col gap-5">
      <form aria-label="New change request" className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); onCreate({ ...form, title: form.title.trim() }); }}>
        <Field label="Title"><Input value={form.title} onChange={set("title")} autoFocus placeholder="What should change?" /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Category"><Select value={form.category} onChange={set("category")}>{vocab.request_categories.map((v) => <option key={v} value={v}>{words(v)}</option>)}</Select></Field>
          <Field label="Priority"><Select value={form.priority} onChange={set("priority")}>{vocab.request_priorities.map((v) => <option key={v} value={v}>{words(v)}</option>)}</Select></Field>
        </div>
        <Field label="Description"><Textarea value={form.description} onChange={set("description")} rows={3} /></Field>
        <Field label="Reason"><Textarea value={form.reason} onChange={set("reason")} rows={2} placeholder="Why is it needed? A field failure, a cost saving, a supplier change…" /></Field>
        <Actions busy={busy} disabled={!form.title.trim()} label="Create request" onCancel={onCancel} />
      </form>
      <details className="text-sm">
        <summary className="cursor-pointer font-semibold text-muted">Draft it with the assistant</summary>
        <div className="mt-3"><AiChangeRequestProposer onApplied={onAiApplied} /></div>
      </details>
    </div>
  );
}

function OrderForm({ vocab, busy, onCancel, onCreate }) {
  const [form, setForm] = useState(EMPTY_ORDER);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  return (
    <form aria-label="New change order" className="flex flex-col gap-4" onSubmit={(e) => {
      e.preventDefault();
      const { date = "", ...rest } = form;
      // planning reads the date from the order's effective context: parts change for orders due on or after it
      onCreate({ ...rest, title: form.title.trim(), ...(form.effective_strategy === "DATE" && date ? { effective_context: { date } } : {}) });
    }}>
      <p className="m-0 text-sm text-muted">Orders usually come from an approved request. Start one here for a change that needs no request.</p>
      <Field label="Title"><Input value={form.title} onChange={set("title")} autoFocus /></Field>
      <Field label="Takes effect"><Select value={form.effective_strategy} onChange={set("effective_strategy")}>{vocab.effective_strategies.map((v) => <option key={v} value={v}>{words(v)}</option>)}</Select></Field>
      {form.effective_strategy === "DATE" ? <Field label="Takes effect on" hint="Leave empty to take effect the day it is released."><Input type="date" value={form.date ?? ""} onChange={set("date")} /></Field> : null}
      <Field label="Description"><Textarea value={form.description} onChange={set("description")} rows={3} /></Field>
      <Actions busy={busy} disabled={!form.title.trim()} label="Create order" onCancel={onCancel} />
    </form>
  );
}

function NoticeForm({ released, preset, busy, onCancel, onCreate }) {
  const [form, setForm] = useState({ ...EMPTY_NOTICE, change_order_id: preset });
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const order = released.find((o) => String(o.id) === String(form.change_order_id));
  return (
    <form aria-label="New change notice" className="flex flex-col gap-4" onSubmit={(e) => {
      e.preventDefault();
      onCreate({ change_order_id: Number(form.change_order_id), title: form.title.trim() || `Notice: ${order?.title || ""}`, distribution: form.distribution.split(",").map((v) => v.trim()).filter(Boolean) });
    }}>
      <p className="m-0 text-sm text-muted">Tell the people who build, buy and inspect it that a released change takes effect.</p>
      <Field label="Change order">
        <Select value={form.change_order_id} onChange={set("change_order_id")}>
          <option value="">Choose a released order…</option>
          {released.map((o) => <option key={o.id} value={o.id}>{o.order_number} {o.title}</option>)}
        </Select>
      </Field>
      <Field label="Title" hint="Optional. The order's title is used if empty."><Input value={form.title} onChange={set("title")} /></Field>
      <Field label="Send to" hint="Departments or groups, separated by commas."><Input value={form.distribution} onChange={set("distribution")} placeholder="engineering, manufacturing, quality" /></Field>
      <Actions busy={busy} disabled={!form.change_order_id} label="Create notice" onCancel={onCancel} />
    </form>
  );
}

function Settings({ configuration, onSave, onSeed, busy, onAiApplied }) {
  const entries = Object.entries(configuration);
  return (
    <div className="flex flex-col gap-4">
      <Section title="Settings">
        {entries.length ? (
          <div className="overflow-x-auto">
            <table aria-label="Change settings">
              <thead><tr><th>Setting</th><th>Value</th></tr></thead>
              <tbody>
                {entries.map(([key, value]) => (
                  <tr key={key}>
                    <td>{words(key)}<span className="block text-xs text-muted">{key}</span></td>
                    <td><Input aria-label={key} defaultValue={typeof value === "object" ? JSON.stringify(value) : String(value)} onBlur={(e) => onSave(key, e.target.value)} className="h-9 text-sm" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="m-0 mt-2 text-xs text-muted">A setting is saved when you leave its box.</p>
          </div>
        ) : <p className="m-0 text-sm text-muted">No settings.</p>}
      </Section>
      <AiHealthPanel onApplied={onAiApplied} />
      <Section title="Example data" actions={<Button size="small" variant="secondary" disabled={busy} onClick={onSeed}>Add example change</Button>}>
        <p className="m-0 text-sm text-muted">Adds a seal-leakage request, promoted to an order against the sample pump with one affected item, approved and released, and a notice.</p>
      </Section>
    </div>
  );
}
