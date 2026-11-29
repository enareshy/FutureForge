import React, { useCallback, useEffect, useState } from "react";
import { notifications } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import NotificationDrawer from "../components/NotificationDrawer.jsx";
import { timeAgo } from "../components/notificationLinks.js";
import { EmptyState, LoadingState } from "../components/states/States.jsx";
import NotificationPreferencesPanel from "../components/NotificationPreferencesPanel.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";

const TABS = [
  ["all", "All"],
  ["unread", "Unread"],
  ["tasks", "Tasks"],
  ["approvals", "Approvals"],
  ["system", "System"],
  ["archived", "Archived"],
  ["preferences", "Preferences"],
];

function fmt(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export default function NotificationsPage() {
  const feedback = useFeedback();
  const [tab, setTab] = useState("all");
  const [filters, setFilters] = useState({ q: "", channel: "", priority: "" });
  const [draft, setDraft] = useState({ q: "", channel: "", priority: "" });
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ items: [], total: 0, page: 1, pageSize: 25 });
  const [unread, setUnread] = useState(0);
  const [meta, setMeta] = useState(null);
  const [selected, setSelected] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [denied, setDenied] = useState(false);

  const load = useCallback(async (targetPage = page) => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ page: String(targetPage), pageSize: "25" });
      if (tab === "archived") params.set("archived", "true");
      else if (tab !== "all" && tab !== "preferences") params.set("tab", tab);
      for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
      const res = await notifications.inbox(`?${params.toString()}`);
      setData(res);
      setDenied(false);
    } catch (err) {
      if (err.status === 403) setDenied(true);
      else setError(err);
    } finally {
      setLoading(false);
    }
  }, [tab, filters, page]);

  const loadCount = useCallback(async () => {
    try {
      setUnread((await notifications.unreadCount()).unread || 0);
    } catch {
      /* best effort */
    }
  }, []);

  useEffect(() => {
    if (tab === "preferences") return;
    load(page);
  }, [tab, filters, page, load]);

  useEffect(() => {
    loadCount();
    notifications.meta().then(setMeta).catch(() => {});
  }, [loadCount]);

  async function markRead(item) {
    try {
      const res = await notifications.markRead(item.id);
      setSelected((prev) => (prev && prev.id === item.id ? res : prev));
      setData((prev) => ({ ...prev, items: prev.items.map((n) => (n.id === item.id ? res : n)) }));
      loadCount();
    } catch (err) {
      feedback.failure(err, { method: "PUT" });
    }
  }

  // Opening an unread notification marks it read, as the bell does. Best effort: the notification
  // still opens if this fails, and the Mark read control remains.
  function open(item) {
    setSelected(item);
    if (!item.read) markRead(item);
  }

  async function markUnread(item) {
    try {
      const res = await notifications.markUnread(item.id);
      setSelected((prev) => (prev && prev.id === item.id ? res : prev));
      setData((prev) => ({ ...prev, items: prev.items.map((n) => (n.id === item.id ? res : n)) }));
      loadCount();
    } catch (err) {
      feedback.failure(err, { method: "PUT" });
    }
  }

  async function archive(item) {
    try {
      await notifications.archive(item.id);
      feedback.success("Notification archived.", { title: "Archived" });
      setSelected(null);
      load(page);
      loadCount();
    } catch (err) {
      feedback.failure(err, { method: "PUT" });
    }
  }

  async function remove(item) {
    try {
      await notifications.remove(item.id);
      feedback.success("Notification deleted.", { title: "Deleted" });
      setSelected(null);
      load(page);
      loadCount();
    } catch (err) {
      feedback.failure(err, { method: "DELETE" });
    }
  }

  async function markAllRead() {
    try {
      await notifications.markAllRead();
      feedback.success("All notifications marked as read.");
      load(page);
      loadCount();
    } catch (err) {
      feedback.failure(err, { method: "POST" });
    }
  }

  async function archiveAllRead() {
    try {
      await notifications.archiveAllRead();
      feedback.success("Read notifications archived.", { title: "Archived" });
      load(page);
      loadCount();
    } catch (err) {
      feedback.failure(err, { method: "POST" });
    }
  }

  function applyFilters(e) {
    e.preventDefault();
    setPage(1);
    setFilters(draft);
  }

  const filtersActive = Boolean(filters.q || filters.channel || filters.priority);
  function resetFilters() {
    setDraft({ q: "", channel: "", priority: "" });
    setFilters({ q: "", channel: "", priority: "" });
    setPage(1);
  }
  const totalPages = Math.max(1, Math.ceil((data.total || 0) / (data.pageSize || 25)));
  const channels = meta?.channels || [];
  const channelLabels = meta?.channel_labels || {};
  const priorities = meta?.priorities || ["low", "normal", "high", "urgent"];

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Communication</div>
          <h1>Notifications</h1>
          <div className="sub">Your inbox, preferences, and delivery history.</div>
        </div>
        <div className="inline">
          <span className="badge">{unread} unread</span>
          <button className="btn secondary" type="button" onClick={markAllRead}>Mark all read</button>
          <button className="btn ghost" type="button" onClick={archiveAllRead}>Archive read</button>
        </div>
      </div>

      <div className="tabs">
        {TABS.map(([key, label]) => (
          <button key={key} type="button" className={`tab ${tab === key ? "active" : ""}`} onClick={() => { setTab(key); setPage(1); }}>
            {label}
          </button>
        ))}
      </div>

      {error ? <ErrorNotice error={error} ctx={{ method: "GET" }} onRetry={() => load(page)} /> : null}

      {denied ? (
        <div className="panel audit-empty">
          You do not have permission to view notifications. Ask an administrator for the notifications inbox permission.
        </div>
      ) : null}

      {!denied && tab === "preferences" ? <NotificationPreferencesPanel meta={meta} /> : null}

      {!denied && tab !== "preferences" ? (
        <>
          <form className="panel" onSubmit={applyFilters}>
            <div className="row">
              <label className="field grow"><span>Search</span>
                <input value={draft.q} onChange={(e) => setDraft({ ...draft, q: e.target.value })} placeholder="subject, body, object…" />
              </label>
              <label className="field"><span>Channel</span>
                <select value={draft.channel} onChange={(e) => setDraft({ ...draft, channel: e.target.value })}>
                  <option value="">Any</option>
                  {channels.map((c) => <option key={c} value={c}>{channelLabels[c] || c}</option>)}
                </select>
              </label>
              <label className="field"><span>Priority</span>
                <select value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value })}>
                  <option value="">Any</option>
                  {priorities.map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
              </label>
              <button className="btn" type="submit">Apply</button>
              <button className="btn ghost" type="button" onClick={() => { setDraft({ q: "", channel: "", priority: "" }); setFilters({ q: "", channel: "", priority: "" }); setPage(1); }}>Reset</button>
            </div>
          </form>

          <div className="panel">
            {loading && !data.items.length ? <LoadingState what="notifications" /> : null}
            <ul className="notif-list">
              {data.items.map((item) => (
                <li key={item.id} className={`notif-row ${item.read ? "read" : "unread"}`} onClick={() => open(item)}>
                  <span className={`notif-dot priority-${item.priority}`} />
                  <div className="notif-row-body">
                    <div className="notif-row-top">
                      <button type="button" className="notif-open" onClick={(e) => { e.stopPropagation(); open(item); }}>
                        <b>{item.subject || "(no subject)"}</b>
                      </button>
                      {!item.read ? <span className="badge active">new</span> : null}
                      {item.archived_at ? <span className="badge">archived</span> : null}
                      <span className="audit-item-time" title={fmt(item.created_at)}>{timeAgo(item.created_at)}</span>
                    </div>
                    <div className="notif-row-sub">
                      <span className="chip">{item.event_type || item.channel}</span>
                      <span className="chip">{item.priority}</span>
                      {item.object_name ? <span className="muted">{item.object_type} · {item.object_name}</span> : null}
                      {item.correlation_id ? <span className="mono">{item.correlation_id}</span> : null}
                    </div>
                  </div>
                  <div className="notif-row-actions" onClick={(e) => e.stopPropagation()}>
                    {item.read ? (
                      <button className="btn ghost" type="button" onClick={() => markUnread(item)}>Unread</button>
                    ) : (
                      <button className="btn ghost" type="button" onClick={() => markRead(item)}>Read</button>
                    )}
                    <button className="btn ghost" type="button" onClick={() => archive(item)}>Archive</button>
                  </div>
                </li>
              ))}
            </ul>
            {!data.items.length && !loading && !error ? (
              filtersActive ? (
                <EmptyState
                  kind="no-results"
                  live
                  message="No notifications match the current filters."
                  action={<button type="button" className="btn ghost" onClick={resetFilters}>Clear filters</button>}
                />
              ) : tab === "unread" ? (
                <EmptyState kind="empty" title="No unread notifications" message="You're all caught up." />
              ) : tab === "archived" ? (
                <EmptyState kind="empty" title="Nothing archived" message="Notifications you archive will appear here." />
              ) : (
                <EmptyState kind="empty" title="No notifications yet" message="Messages and alerts addressed to you will appear here." />
              )
            ) : null}
            {data.total > data.pageSize ? (
              <div className="pager">
                <button className="btn ghost" type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
                <span>Page {page} of {totalPages} · {data.total} notifications</span>
                <button className="btn ghost" type="button" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>Next</button>
              </div>
            ) : (
              <div className="pager"><span>{data.total} notifications</span></div>
            )}
          </div>
        </>
      ) : null}

      {selected ? (
        <NotificationDrawer
          notification={selected}
          onClose={() => setSelected(null)}
          onRead={markRead}
          onUnread={markUnread}
          onArchive={archive}
          onDelete={remove}
        />
      ) : null}
    </>
  );
}
