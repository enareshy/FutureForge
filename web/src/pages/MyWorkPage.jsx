import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { myWork } from "../api.js";
import { ai } from "../aiApi.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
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

function Badge({ tone, children }) {
  return <span className={`badge ${tone || ""}`}>{children}</span>;
}

function WorkItem({ item, onAction, busyKey }) {
  const decisions = (item.actions || []).filter((a) => a.id !== "history");
  const history = (item.actions || []).find((a) => a.id === "history");
  const ref = item.reference;
  return (
    <li className={`mw-item${item.overdue ? " mw-overdue" : ""}`} aria-label={item.title}>
      <div className="mw-main">
        <div className="mw-title">
          {item.link ? <Link to={item.link}>{item.title}</Link> : <strong>{item.title}</strong>}
          <Badge>{item.source_label}</Badge>
          <Badge tone="pending">{statusLabel(item.status)}</Badge>
          {item.priority ? <Badge tone={["urgent", "high"].includes(item.priority) ? "locked" : "inactive"}>{item.priority}</Badge> : null}
          {item.risk ? <Badge tone="locked">{item.risk} risk</Badge> : null}
          {item.overdue ? <Badge tone="locked">Overdue</Badge> : item.due_soon ? <Badge tone="pending">Due soon</Badge> : null}
        </div>
        {item.description ? <p className="muted">{item.description}</p> : null}
        <p className="mw-meta">
          {ref?.label ? (
            <span>
              Record: {ref.link ? <Link to={ref.link}>{ref.label}</Link> : ref.label}
            </span>
          ) : null}
          {item.initiated_by ? <span>From: {item.initiated_by}</span> : null}
          {item.due_at ? (
            <span>
              {item.deadline_label || "Due"}: {String(item.due_at).slice(0, 16).replace("T", " ")} ({dueLabel(item.due_at)})
            </span>
          ) : null}
        </p>
        {item.delegated ? (
          <p className="subtle">
            {(item.actions || []).some((a) => ["approve", "reject", "request_changes"].includes(a.id))
              ? "Assigned to someone you cover. You can decide it for them; the decision is recorded under your name."
              : "Assigned to someone you cover. Only they can decide it."}
          </p>
        ) : null}
        {item.own_request ? <p className="subtle">You requested this, so you can’t decide it yourself.</p> : null}
        {item.waiting_on_approvers ? <p className="subtle">Waiting for the approvers.</p> : null}
        {item.kind === "queue" ? <p className="subtle">Shared queue. Open it to review and decide.</p> : null}
      </div>
      <div className="mw-actions">
        {decisions.map((a) => (
          <button
            key={a.id}
            type="button"
            className={`btn ${["reject", "request_changes"].includes(a.id) ? "ghost" : "secondary"}`}
            disabled={busyKey === item.key}
            onClick={() => onAction("decide", item, a)}
          >
            {a.label}
          </button>
        ))}
        {history ? (
          <button type="button" className="btn ghost" onClick={() => onAction("history", item, history)}>
            {history.label}
          </button>
        ) : null}
        {!isActionable(item) && item.link ? <Link className="btn ghost" to={item.link}>Open</Link> : null}
      </div>
    </li>
  );
}

function Filters({ filters, setFilters, tab }) {
  const set = (patch) => setFilters((f) => ({ ...f, ...patch, page: 1 }));
  return (
    <form className="mw-filters" role="search" aria-label="Filter work" onSubmit={(e) => e.preventDefault()}>
      <label className="field">
        <span>Search</span>
        <input value={filters.q} onChange={(e) => set({ q: e.target.value })} placeholder="Title or record" />
      </label>
      <label className="field">
        <span>Source</span>
        <select value={filters.source} onChange={(e) => set({ source: e.target.value })}>
          <option value="">All sources</option>
          {SOURCE_FILTERS.map((s) => (
            <option key={s.id} value={s.id}>{s.label}</option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Priority</span>
        <select value={filters.priority} onChange={(e) => set({ priority: e.target.value })}>
          <option value="">Any priority</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>
      </label>
      {tab !== "attention" ? (
        <label className="field">
          <span>Due</span>
          <select value={filters.due} onChange={(e) => set({ due: e.target.value })}>
            <option value="">Any</option>
            <option value="overdue">Overdue</option>
            <option value="soon">Due soon</option>
            <option value="dated">Has a due date</option>
            <option value="undated">No due date</option>
          </select>
        </label>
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
      {refreshing ? <p className="state-refreshing muted" role="status">Refreshing…</p> : null}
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
        <ul className="mw-list">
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
        <ul className="mw-list" aria-label="Completed work">
          {data.completed.map((c) => (
            <li key={c.key} className="mw-item">
              <div className="mw-main">
                <div className="mw-title">
                  {c.link ? <Link to={c.link}>{c.title}</Link> : <strong>{c.title}</strong>}
                  <Badge>{c.source_label}</Badge>
                  <Badge tone="active">{statusLabel(c.outcome)}</Badge>
                </div>
                <p className="mw-meta">
                  {c.reference?.label ? <span>Record: {c.reference.link ? <Link to={c.reference.link}>{c.reference.label}</Link> : c.reference.label}</span> : null}
                  {c.completed_at ? <span>Completed: {String(c.completed_at).slice(0, 16).replace("T", " ")}</span> : null}
                </p>
              </div>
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
        <ul className="mw-list" aria-label="Work items">
          {extra.map((i) => (
            <WorkItem key={i.key} item={i} onAction={onAction} busyKey={busyKey} />
          ))}
          {data.items.map((i) => (
            <WorkItem key={i.key} item={i} onAction={onAction} busyKey={busyKey} />
          ))}
        </ul>
        {pages > 1 ? (
          <nav className="mw-pager" aria-label="Pagination">
            <button type="button" className="btn ghost" disabled={filters.page <= 1} onClick={() => setFilters((f) => ({ ...f, page: f.page - 1 }))}>
              Previous
            </button>
            <span aria-live="polite">
              Page {data.page} of {pages} · {total} items
            </span>
            <button type="button" className="btn ghost" disabled={filters.page >= pages} onClick={() => setFilters((f) => ({ ...f, page: f.page + 1 }))}>
              Next
            </button>
          </nav>
        ) : null}
      </>
    );
  };

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">My workspace</div>
          <h1>My work</h1>
          <p className="sub">Tasks and approvals waiting for you, from every module, in one place.</p>
        </div>
        <button type="button" className="btn ghost" onClick={reloadAll}>Refresh</button>
      </div>

      <ul className="ws-counters mw-summary" aria-label="Summary">
        <li>
          <strong>{summary.status === "ready" ? counts.open : "—"}</strong>
          <span>open items</span>
        </li>
        <li>
          <strong>{summary.status === "ready" ? counts.approvals : "—"}</strong>
          <span>approvals waiting</span>
        </li>
        <li>
          <strong>{summary.status === "ready" ? counts.overdue : "—"}</strong>
          <span>overdue</span>
        </li>
        <li>
          <strong>{summary.status === "ready" ? counts.dueSoon : "—"}</strong>
          <span>due soon</span>
        </li>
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

      <div role="tablist" aria-label="Work views" className="mw-tabs">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`btn ${tab === t.id ? "" : "ghost"}`}
            onClick={() => {
              setTab(t.id);
              setFilters(EMPTY_FILTERS);
            }}
          >
            {t.label}
            {t.id === "agents" && agents.status === "ready" ? ` (${agents.data.total})` : ""}
          </button>
        ))}
      </div>

      {serverTab && tab !== "completed" ? <Filters filters={filters} setFilters={setFilters} tab={tab} /> : null}

      <section className="panel" role="tabpanel" aria-label={TABS.find((t) => t.id === tab).label}>
        {listBody()}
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
    </>
  );
}
