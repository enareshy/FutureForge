import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { myWork } from "../api.js";
import { ai } from "../aiApi.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { Badge as UiBadge, Button, Input, Page, SavedViews, Select, buttonVariants } from "../ui/index.ts";
import { EmptyState, LoadingState, UnavailableState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { dueLabel } from "../workspace/model.js";
import DecisionDialog from "../mywork/DecisionDialog.jsx";
import HistoryDialog from "../mywork/HistoryDialog.jsx";
import {
  PRIORITIES,
  SOURCE_FILTERS,
  TABS,
  buildQuery,
  fromAgentApproval,
  isActionable,
  requestFor,
  statusLabel,
  summarize,
} from "../mywork/model.js";
import { localStamp } from "../ui/time.ts";

// One place for the work waiting on the signed-in user. The server lists work from the
// workflow, lifecycle, change, reference-data and quality modules; AI agent approvals
// come from the AI service. Every action calls the API of the module that owns the item,
// which checks permission, assignment, sequencing and comment rules again - this page
// only offers what the server said is supported.

// Loads on mount and whenever `key` changes or reload() is called. Read-only requests
// only, so retrying is always safe.
function useLoad(loader, key, enabled = true) {
  const [state, setState] = useState({ status: enabled ? "loading" : "idle", data: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!enabled) {
      setState({ status: "idle", data: null, error: null });
      return undefined;
    }
    let live = true;
    setState((s) => ({ ...s, status: "loading", error: null }));
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: error?.status === 403 ? "forbidden" : "error", data: null, error }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce, enabled]);
  // When a request is enabled, the first render before the effect runs is "loading", not idle:
  // a view that has just become active must never be drawn as if its data had arrived.
  const status = enabled && state.status === "idle" ? "loading" : state.status;
  return { ...state, status, reload: useCallback(() => setNonce((n) => n + 1), []) };
}

const PRIORITY_TONE = { urgent: "alert", high: "attention", normal: "neutral", low: "neutral" };
const when = (v) => localStamp(v);
const cap = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1) : "");

// One piece of work: what it is and where it comes from on the left, the decisions the server offers on the right.
function WorkItem({ item, onAction, busyKey }) {
  const decisions = (item.actions || []).filter((a) => a.id !== "history");
  const history = (item.actions || []).find((a) => a.id === "history");
  const ref = item.reference;
  return (
    <li
      aria-label={item.title}
      className={`flex flex-wrap items-start justify-between gap-4 border-0 border-b border-solid border-border px-5 py-4 last:border-b-0${item.overdue ? " border-l-4 border-l-danger" : ""}`}
    >
      <div className="flex min-w-0 flex-[1_1_420px] flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          {item.link ? <Link to={item.link} className="font-semibold text-accent hover:underline">{item.title}</Link> : <strong>{item.title}</strong>}
          <UiBadge tone="info" size="small">{statusLabel(item.status)}</UiBadge>
          {item.priority ? <UiBadge tone={PRIORITY_TONE[item.priority] || "neutral"} size="small">{cap(item.priority)}</UiBadge> : null}
          {item.risk ? <UiBadge tone="alert" size="small">{cap(item.risk)} risk</UiBadge> : null}
          {item.overdue ? <UiBadge tone="alert" size="small">Overdue</UiBadge> : item.due_soon ? <UiBadge tone="attention" size="small">Due soon</UiBadge> : null}
        </div>
        {item.description ? <p className="m-0 text-sm text-muted">{item.description}</p> : null}
        <p className="m-0 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
          <span>{item.source_label}</span>
          {ref?.label ? <span>Record: {ref.link ? <Link to={ref.link} className="text-accent hover:underline">{ref.label}</Link> : ref.label}</span> : null}
          {item.initiated_by ? <span>From {item.initiated_by}</span> : null}
          {item.due_at ? <span>{item.deadline_label || "Due"} {when(item.due_at)} ({dueLabel(item.due_at)})</span> : null}
        </p>
        {item.delegated ? (
          <p className="m-0 text-sm text-muted">
            {(item.actions || []).some((a) => ["approve", "reject", "request_changes"].includes(a.id))
              ? "Assigned to someone you cover. You can decide it for them; the decision is recorded under your name."
              : "Assigned to someone you cover. Only they can decide it."}
          </p>
        ) : null}
        {item.own_request ? <p className="m-0 text-sm text-muted">You requested this, so you can’t decide it yourself.</p> : null}
        {item.waiting_on_approvers ? <p className="m-0 text-sm text-muted">Waiting for the approvers.</p> : null}
        {item.kind === "queue" ? <p className="m-0 text-sm text-muted">Shared queue. Open it to review and decide.</p> : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {decisions.map((a, i) => (
          <Button
            key={a.id}
            size="small"
            variant={["reject", "request_changes"].includes(a.id) ? "secondary" : i === 0 ? "primary" : "secondary"}
            disabled={busyKey === item.key}
            onClick={() => onAction("decide", item, a)}
          >
            {a.label}
          </Button>
        ))}
        {history ? <Button size="small" variant="ghost" onClick={() => onAction("history", item, history)}>{history.label}</Button> : null}
        {!isActionable(item) && item.link ? <Link className={buttonVariants({ variant: "secondary", size: "small" })} to={item.link}>Open</Link> : null}
      </div>
    </li>
  );
}

function Filters({ filters, setFilters, tab }) {
  const set = (patch) => setFilters((f) => ({ ...f, ...patch, page: 1 }));
  const box = "h-10 text-sm";
  return (
    <form className="flex flex-wrap items-center gap-2 border-0 border-b border-solid border-border px-5 py-3" role="search" aria-label="Filter work" onSubmit={(e) => e.preventDefault()}>
      <Input type="search" aria-label="Search" className={`${box} max-w-sm flex-[1_1_240px]`} value={filters.q} onChange={(e) => set({ q: e.target.value })} placeholder="Search title or record" />
      <Select aria-label="Source" className={`${box} w-auto`} value={filters.source} onChange={(e) => set({ source: e.target.value })}>
        <option value="">All sources</option>
        {SOURCE_FILTERS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
      </Select>
      <Select aria-label="Priority" className={`${box} w-auto`} value={filters.priority} onChange={(e) => set({ priority: e.target.value })}>
        <option value="">Any priority</option>
        {PRIORITIES.map((p) => <option key={p} value={p}>{cap(p)}</option>)}
      </Select>
      {tab !== "attention" ? (
        <Select aria-label="Due" className={`${box} w-auto`} value={filters.due} onChange={(e) => set({ due: e.target.value })}>
          <option value="">Any due date</option>
          <option value="overdue">Overdue</option>
          <option value="soon">Due soon</option>
          <option value="dated">Has a due date</option>
          <option value="undated">No due date</option>
        </Select>
      ) : null}
    </form>
  );
}

const EMPTY_FILTERS = { q: "", source: "", priority: "", due: "", status: "", page: 1 };

export default function MyWorkPage({ me }) {
  const feedback = useFeedback();
  const [tab, setTab] = useState("all");
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [dialog, setDialog] = useState(null);
  const [busyKey, setBusyKey] = useState(null);
  const [agentDenied, setAgentDenied] = useState(false);

  const serverTab = tab !== "agents";
  const query = buildQuery({ tab, ...filters });
  const work = useLoad(() => myWork.get(query), query, serverTab);
  // The summary must not change with the tab or filters, so it has its own request.
  const summary = useLoad(() => myWork.get("?pageSize=1"), "summary");
  const agents = useLoad(
    () => ai.agentApprovals({ status: "pending", limit: 100 }).then((page) => ({ items: page?.items || [], total: page?.meta?.total ?? page?.total ?? (page?.items || []).length })),
    "agents"
  );

  const agentItems = useMemo(
    () => (agents.data?.items || []).map((a) => fromAgentApproval(a, { me, dueSoonDays: summary.data?.due_soon_days || 3 })),
    [agents.data, me, summary.data]
  );
  const visibleAgentItems = agentDenied ? agentItems.map((i) => ({ ...i, actions: [] })) : agentItems;
  const attentionAgents = visibleAgentItems.filter((i) => i.overdue || i.due_soon);

  const reloadAll = () => {
    work.reload();
    summary.reload();
    agents.reload();
  };

  async function perform(item, action, comment) {
    setBusyKey(item.key);
    try {
      if (action.agent) {
        try {
          if (action.agent === "approve") await ai.approveAgentApproval(item.source_id, comment.trim() ? { reason: comment.trim() } : {});
          else await ai.rejectAgentApproval(item.source_id, { reason: comment.trim() });
        } catch (err) {
          // The AI service decides who may decide agent approvals; stop offering what it refused.
          if (err?.status === 403) setAgentDenied(true);
          throw err;
        }
      } else {
        await myWork.perform(requestFor(action, comment));
      }
      feedback.success(`${action.label} recorded for “${item.title}”.`, { title: "Done", key: `done-${item.key}-${action.id}` });
      setDialog(null);
      reloadAll();
    } catch (err) {
      // Someone else may have acted first: show the reason, and refresh what is listed.
      if (err?.status === 409) reloadAll();
      throw err;
    } finally {
      setBusyKey(null);
    }
  }

  function onAction(kind, item, action) {
    setDialog({ kind, item, action });
  }

  const counts = summarize(summary.data?.counts, agents.status === "ready" ? agents.data?.total : 0);
  const sourceProblems = Object.entries(work.data?.sources || {}).filter(([, s]) => s.status === "error");
  const total = work.data?.total ?? 0;
  const pageSize = work.data?.pageSize || 25;
  const pages = Math.max(1, Math.ceil(total / pageSize));

  // Filters being applied is what separates "nothing matches" from "nothing is waiting for you".
  const filtersActive = Boolean(filters.q || filters.source || filters.priority || filters.due || filters.status);
  const clearFilters = (
    <button type="button" className="btn ghost" onClick={() => setFilters(EMPTY_FILTERS)}>
      Clear filters
    </button>
  );
  // A refresh keeps the list on screen (marked busy) instead of replacing it with a loading line.
  const refreshing = (tab === "agents" ? agents : work).status === "loading" && Boolean((tab === "agents" ? agents : work).data);
  const listBody = () => (
    <div aria-busy={refreshing || undefined}>
      {refreshing ? <p className="m-0 px-5 pt-3 text-sm text-muted" role="status">Refreshing…</p> : null}
      {renderList()}
    </div>
  );
  const renderList = () => {
    if (tab === "agents") {
      if (agents.status === "loading" && !agents.data) return <LoadingState what="agent approvals" />;
      if (agents.status === "forbidden") return <UnavailableState what="AI agent approvals" plural />;
      if (agents.status === "error") return <ErrorNotice error={agents.error} onRetry={agents.reload} />;
      if (!visibleAgentItems.length) return <EmptyState kind="empty" title="No agent approvals waiting" message="No AI agent approvals are waiting for a decision." />;
      return (
        <ul className="m-0 list-none p-0">
          {visibleAgentItems.map((i) => (
            <WorkItem key={i.key} item={i} onAction={onAction} busyKey={busyKey} />
          ))}
        </ul>
      );
    }
    if (work.status === "loading" && !work.data) return <LoadingState what="your work" />;
    if (work.status === "error") return <ErrorNotice error={work.error} onRetry={work.reload} />;
    if (work.status === "forbidden") return <UnavailableState what="My work" />;
    const data = work.data;
    if (tab === "completed") {
      return data.completed.length ? (
        <ul className="m-0 list-none p-0" aria-label="Completed work">
          {data.completed.map((c) => (
            <li key={c.key} className="flex flex-col gap-1.5 border-0 border-b border-solid border-border px-5 py-4 last:border-b-0">
              <div className="flex flex-wrap items-center gap-2">
                {c.link ? <Link to={c.link} className="font-semibold text-accent hover:underline">{c.title}</Link> : <strong>{c.title}</strong>}
                <UiBadge tone="good" size="small">{statusLabel(c.outcome)}</UiBadge>
              </div>
              <p className="m-0 flex flex-wrap gap-x-4 text-sm text-muted">
                <span>{c.source_label}</span>
                {c.reference?.label ? <span>Record: {c.reference.link ? <Link to={c.reference.link} className="text-accent hover:underline">{c.reference.label}</Link> : c.reference.label}</span> : null}
                {c.completed_at ? <span>Completed {when(c.completed_at)}</span> : null}
              </p>
            </li>
          ))}
        </ul>
      ) : filtersActive ? (
        <EmptyState kind="no-results" live message="No completed items match the current filters." action={clearFilters} />
      ) : (
        <EmptyState kind="no-activity" message={`Nothing completed recently${sourceProblems.length ? ", from the sources that could be read" : ""}.`} />
      );
    }
    const extra = tab === "attention" ? attentionAgents : [];
    if (!data.items.length && !extra.length) {
      if (filtersActive) return <EmptyState kind="no-results" live message="No work items match the current filters." action={clearFilters} />;
      return sourceProblems.length ? (
        <p className="muted">Nothing found in the sources that loaded. Some sources couldn’t be read, so this list may be incomplete.</p>
      ) : (
        <EmptyState
          kind="empty"
          title={tab === "attention" ? "Nothing needs attention" : "You're all caught up"}
          message={tab === "attention" ? "Nothing is overdue or due soon." : "You have no pending work. Nothing is waiting for you."}
        />
      );
    }
    return (
      <>
        <ul className="m-0 list-none p-0" aria-label="Work items">
          {extra.map((i) => (
            <WorkItem key={i.key} item={i} onAction={onAction} busyKey={busyKey} />
          ))}
          {data.items.map((i) => (
            <WorkItem key={i.key} item={i} onAction={onAction} busyKey={busyKey} />
          ))}
        </ul>
        {pages > 1 ? (
          <nav className="flex items-center justify-between gap-3 border-0 border-t border-solid border-border px-5 py-3 text-sm" aria-label="Pagination">
            <Button size="small" variant="secondary" disabled={filters.page <= 1} onClick={() => setFilters((f) => ({ ...f, page: f.page - 1 }))}>Previous</Button>
            <span aria-live="polite" className="text-muted">Page {data.page} of {pages} · {total} items</span>
            <Button size="small" variant="secondary" disabled={filters.page >= pages} onClick={() => setFilters((f) => ({ ...f, page: f.page + 1 }))}>Next</Button>
          </nav>
        ) : null}
      </>
    );
  };

  const tile = (value, label, tone) => (
    <li className="flex min-w-36 flex-1 flex-col gap-1 rounded-ui border border-solid border-border bg-surface px-4 py-3">
      <strong className={`text-2xl font-semibold tabular-nums${tone && summary.status === "ready" && value > 0 ? ` text-${tone}` : ""}`}>{summary.status === "ready" ? value : "—"}</strong>
      <span className="text-sm text-muted">{label}</span>
    </li>
  );

  return (
    <Page>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="m-0 text-2xl font-semibold">My work</h1>
          <p className="m-0 mt-1 text-sm text-muted">Tasks and approvals waiting for you, from every module, in one place.</p>
        </div>
        <Button variant="secondary" onClick={reloadAll}>Refresh</Button>
      </div>

      <ul className="m-0 flex list-none flex-wrap gap-3 p-0" aria-label="Summary">
        {tile(counts.open, "open items")}
        {tile(counts.approvals, "approvals waiting")}
        {tile(counts.overdue, "overdue", "danger")}
        {tile(counts.dueSoon, "due soon", "warn")}
      </ul>
      {summary.status === "error" ? <ErrorNotice error={summary.error} onRetry={summary.reload} compact /> : null}

      {sourceProblems.map(([name, s]) => (
        <ErrorNotice
          key={name}
          error={Object.assign(new Error("source failed"), { status: 500, method: "GET", requestId: s.request_id })}
          ctx={{ method: "GET" }}
          onRetry={work.reload}
          compact
        />
      ))}

      <SavedViews
        label="Work views"
        views={TABS.map((t) => ({ key: t.id, label: `${t.label}${t.id === "agents" && agents.status === "ready" ? ` (${agents.data.total})` : ""}` }))}
        value={tab}
        onChange={(id) => { setTab(id); setFilters(EMPTY_FILTERS); }}
      />

      <section className="overflow-hidden rounded-ui border border-solid border-border bg-surface" role="tabpanel" aria-label={TABS.find((t) => t.id === tab).label}>
        {serverTab && tab !== "completed" ? <Filters filters={filters} setFilters={setFilters} tab={tab} /> : null}
        <div className="[&>div>.state]:m-5 [&>div>p]:mx-5">{listBody()}</div>
      </section>

      {dialog?.kind === "decide" ? (
        <DecisionDialog
          item={dialog.item}
          action={dialog.action}
          onSubmit={(comment) => perform(dialog.item, dialog.action, comment)}
          onCancel={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === "history" ? (
        <HistoryDialog item={dialog.item} action={dialog.action} onClose={() => setDialog(null)} />
      ) : null}
    </Page>
  );
}
