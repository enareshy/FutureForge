import { LoadingState } from "../components/states/States.jsx";
import React from "react";
import { Link } from "react-router-dom";
import { bom, iam, manufacturingQuality, myWork, notifications, objects, pdm } from "../api.js";
import { ai } from "../aiApi.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { useSection } from "../workspace/useSection.js";
import { summarize as summarizeWork } from "../mywork/model.js";
import {
  aiEntriesFor,
  dueLabel,
  greeting,
  quickActionsFor,
  summarizeBom,
  summarizePdm,
  summarizeQuality,
  workspaceDescription,
  workspacesFor,
} from "../workspace/model.js";

// Role-aware home. What appears is decided by the server (GET /api/workspace: the
// user's effective permissions and the deployment edition), and every number and
// list comes from the module's own API, which authorizes and tenant-scopes it again.
// A section the user may not see is simply absent; a section that failed says so and
// can be retried; a count is only "0" when the server said zero.

function Card({ title, to, linkLabel, children, wide }) {
  return (
    <section className={`panel ws-card${wide ? " ws-wide" : ""}`} aria-label={title}>
      <div className="panel-head">
        <h3>{title}</h3>
        {to ? <Link to={to}>{linkLabel || "Open"}</Link> : null}
      </div>
      {children}
    </section>
  );
}

function Loading({ what }) {
  return <LoadingState what={what} />;
}

function Stats({ items }) {
  return (
    <dl className="ws-stats">
      {items.map((s) => (
        <div key={s.label} className="ws-stat">
          <dd>
            {s.value === null || s.value === undefined ? (
              <span title="Not available" aria-label="Not available">
                —
              </span>
            ) : (
              s.value
            )}
          </dd>
          <dt>{s.label}</dt>
        </div>
      ))}
    </dl>
  );
}

// Shared body for a section: loading, failure (retryable), or the content.
function Body({ section, what, children }) {
  if (section.status === "loading") return <Loading what={what} />;
  if (section.status === "error") return <ErrorNotice error={section.error} onRetry={section.reload} />;
  return children;
}

function MetricCard({ title, to, section, summarize, empty }) {
  if (section.status === "idle" || section.status === "forbidden") return null;
  const stats = section.status === "ready" ? summarize(section.data) : null;
  return (
    <Card title={title} to={to}>
      <Body section={section} what={title.toLowerCase()}>
        {stats ? (
          <Stats items={stats} />
        ) : (
          <p className="muted">{empty || "These figures are not available right now."}</p>
        )}
      </Body>
    </Card>
  );
}

// A summary of /api/my-work - the same request, counts and AI approvals total as the My work
// page - so the two always agree. The full list, filters and actions live on that page.
function MyWork({ enabled, mine, notificationsCount, agentApprovals, caps }) {
  if (!enabled && !(caps.notifications && notificationsCount.status !== "forbidden")) return null;
  if (mine.status === "forbidden") return null;
  const agentTotal = agentApprovals.status === "ready" && typeof agentApprovals.data?.total === "number" ? agentApprovals.data.total : 0;
  const counts = mine.status === "ready" ? summarizeWork(mine.data.counts, agentTotal) : null;
  const items = mine.data?.items || [];
  const problems = Object.values(mine.data?.sources || {}).filter((s) => s.status === "error").length;
  return (
    <Card title="My work" to="/my-work" linkLabel="Open My work" wide>
      <ul className="ws-counters">
        <li>
          <strong>{counts ? counts.approvals : "—"}</strong>
          <span>awaiting your approval</span>
        </li>
        <li>
          <strong>{counts ? counts.open : "—"}</strong>
          <span>open items</span>
        </li>
        <li>
          <strong>{counts ? counts.overdue : "—"}</strong>
          <span>overdue</span>
        </li>
        <li>
          <strong>{counts ? counts.dueSoon : "—"}</strong>
          <span>due soon</span>
        </li>
        {caps.notifications && notificationsCount.status !== "forbidden" ? (
          <li>
            <strong>{notificationsCount.status === "ready" ? (notificationsCount.data?.unread ?? "—") : "—"}</strong>
            <span>unread notifications</span>
          </li>
        ) : null}
      </ul>
      <Body section={mine} what="your work">
        {problems ? (
          <p className="subtle">Some sources couldn’t be read, so these figures may be incomplete. Open My work to retry.</p>
        ) : null}
        {items.length ? (
          <ul className="ws-list">
            {items.map((t) => (
              <li key={t.key}>
                <Link to="/my-work">{t.title}</Link>
                <span className="muted">
                  {t.source_label}
                  {t.overdue ? " · overdue" : t.due_soon ? " · due soon" : ""}
                </span>
              </li>
            ))}
          </ul>
        ) : problems ? null : (
          <p className="muted">Nothing is waiting for you right now.</p>
        )}
      </Body>
    </Card>
  );
}

function Recent({ caps, recentObjects, inbox }) {
  const showObjects = caps.objects && recentObjects.status !== "forbidden";
  const showInbox = caps.notifications && inbox.status !== "forbidden";
  if (!showObjects && !showInbox) return null;
  return (
    <Card title="Recent activity" wide>
      <div className="ws-two">
        {showObjects ? (
          <div>
            <h4>Recently updated records</h4>
            <Body section={recentObjects} what="recent records">
              {(recentObjects.data?.items || []).length ? (
                <ul className="ws-list">
                  {recentObjects.data.items.map((o) => (
                    <li key={o.id}>
                      <Link to={`/objects/${o.id}`}>{o.name || o.code}</Link>
                      <span className="muted">
                        {o.type?.name ? `${o.type.name} · ` : ""}
                        {String(o.updated_at || "").slice(0, 10)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">No records yet.</p>
              )}
            </Body>
          </div>
        ) : null}
        {showInbox ? (
          <div>
            <h4>Latest notifications</h4>
            <Body section={inbox} what="notifications">
              {(inbox.data?.items || []).length ? (
                <ul className="ws-list">
                  {inbox.data.items.map((n) => (
                    <li key={n.id}>
                      <Link to="/notifications">{n.subject || "(no subject)"}</Link>
                      <span className="muted">{String(n.created_at || "").slice(0, 10)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">No notifications.</p>
              )}
            </Body>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function Administration({ caps, counts }) {
  const entries = [
    ["Organizations", "organizations", counts.organizations, "/organizations"],
    ["Users", "users", counts.users, "/users"],
    ["Groups", "groups", counts.groups, "/groups"],
    ["Roles", "roles", counts.roles, "/roles"],
  ].filter(([, cap, section]) => caps[cap] && section.status !== "forbidden" && section.status !== "idle");
  if (!entries.length) return null;
  return (
    <Card title="Organization overview" wide>
      <ul className="ws-counters">
        {entries.map(([label, , section, to]) => (
          <li key={label}>
            <strong>
              {section.status === "ready" && typeof section.data?.total === "number" ? section.data.total : "—"}
            </strong>
            <Link to={to}>{label}</Link>
            {section.status === "error" ? <span className="muted">unavailable</span> : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function AiCard({ aiCaps }) {
  if (aiCaps.status === "idle" || aiCaps.status === "forbidden") return null;
  if (aiCaps.status === "loading") {
    return (
      <Card title="AI capabilities">
        <Loading what="AI capabilities" />
      </Card>
    );
  }
  if (aiCaps.status === "error") {
    return (
      <Card title="AI capabilities">
        <ErrorNotice error={aiCaps.error} onRetry={aiCaps.reload} />
      </Card>
    );
  }
  const entries = aiEntriesFor(aiCaps.data?.features);
  if (!entries.length) return null;
  return (
    <Card title="AI capabilities" to="/ai" linkLabel="AI overview">
      <ul className="ws-actions">
        {entries.map((e) => (
          <li key={e.to}>
            <Link to={e.to}>{e.label}</Link>
            <span className="muted">{e.hint}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export default function DashboardPage({ me }) {
  const context = useSection(() => iam.workspace(), true);
  const caps = context.data?.capabilities || {};
  const ready = context.status === "ready";
  const on = (key) => ready && Boolean(caps[key]);

  // My work: one request, shared with the My work page.
  const hasWork = ["tasks", "workflow_approvals", "lifecycle_approvals", "mfq_actions", "change_ccb", "reference_approvals"].some(on);
  const mine = useSection(() => myWork.get("?pageSize=5"), hasWork);
  const unread = useSection(() => notifications.unreadCount(), on("notifications"));
  const inbox = useSection(() => notifications.inbox("?pageSize=5"), on("notifications"));
  // Business overview
  const pdmMetrics = useSection(() => pdm.metrics(), on("pdm_metrics"));
  const bomMetrics = useSection(() => bom.metrics(), on("bom_metrics"));
  const qualityMetrics = useSection(() => manufacturingQuality.metrics(), on("mfq_metrics"));
  // Recent activity
  const recentObjects = useSection(() => objects.list("?sort=updated_at&order=desc&pageSize=5"), on("objects"));
  // Organization overview (counts are tenant-scoped by the server)
  const orgCount = useSection(() => iam.orgs("?pageSize=1"), on("organizations"));
  const userCount = useSection(() => iam.users("?pageSize=1"), on("users"));
  const groupCount = useSection(() => iam.groups("?pageSize=1"), on("groups"));
  const roleCount = useSection(() => iam.roles("?pageSize=1"), on("roles"));
  // AI: the AI service decides what this user may use.
  const aiCaps = useSection(() => ai.capabilities(), ready);
  const agentApprovals = useSection(
    () => ai.agentApprovals({ status: "pending", limit: 1 }).then((page) => ({ total: page?.meta?.total })),
    ready && aiCaps.status === "ready"
  );

  if (context.status === "loading") return <Loading what="your workspace" />;
  if (context.status === "error" || context.status === "forbidden") {
    return (
      <>
        <div className="topbar"><div><h1>My workspace</h1></div></div>
        <ErrorNotice error={context.error} onRetry={context.reload} />
        <p className="muted">We couldn't work out what you have access to, so nothing is shown rather than something wrong.</p>
      </>
    );
  }

  const workspaces = workspacesFor(caps);
  const actions = quickActionsFor(caps);
  const showEngineering = on("pdm_metrics") || on("bom_metrics");
  const showQuality = on("mfq_metrics");

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">{context.data?.tenant?.name || "Platform"}</div>
          <h1>My workspace</h1>
          <p className="sub">
            {greeting(me?.display_name)}. {workspaceDescription(workspaces)}
          </p>
          <ul className="ws-chips" aria-label="Your workspaces">
            {workspaces.map((w) => (
              <li key={w.id} className="badge active">
                {w.to ? <Link to={w.to}>{w.label}</Link> : w.label}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="ws-grid">
        <MyWork enabled={hasWork} mine={mine} caps={caps} notificationsCount={unread} agentApprovals={agentApprovals} />

        {showEngineering ? (
          <>
            <MetricCard title="Product data" to="/pdm" section={pdmMetrics} summarize={summarizePdm} />
            <MetricCard title="Bills of material" to="/bom" section={bomMetrics} summarize={summarizeBom} />
          </>
        ) : null}
        {showQuality ? (
          <MetricCard title="Manufacturing & quality" to="/manufacturing-quality" section={qualityMetrics} summarize={summarizeQuality} />
        ) : null}

        <Administration caps={caps} counts={{ organizations: orgCount, users: userCount, groups: groupCount, roles: roleCount }} />

        <Recent caps={caps} recentObjects={recentObjects} inbox={inbox} />

        {actions.length ? (
          <Card title="Quick actions">
            <ul className="ws-actions">
              {actions.map((a) => (
                <li key={a.key}>
                  <Link to={a.to}>{a.label}</Link>
                  <span className="muted">{a.hint}</span>
                </li>
              ))}
            </ul>
          </Card>
        ) : null}

        <AiCard aiCaps={aiCaps} />
      </div>
    </>
  );
}
