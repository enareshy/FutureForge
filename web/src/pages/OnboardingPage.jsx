import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { iam } from "../api.js";
import { formatError, normalizeError } from "../errors.js";
import { FieldError } from "../components/ErrorNotice.jsx";
import { loadAiFacts } from "../onboarding/aiFacts.js";
import {
  MODULE_CATEGORIES,
  SCREENS,
  STATUS_LABEL,
  deriveChecklist,
  moduleAvailability,
  moduleDataState,
  progressOf,
  recommendedRemaining,
  resumeScreen,
} from "../onboarding/model.js";

const TOP_KINDS = ["enterprise", "company"];

function slug(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function StatusBadge({ status }) {
  const tone =
    status === "verified" || status === "reviewed"
      ? "active"
      : status === "pending"
        ? "pending"
        : "inactive";
  return <span className={`badge ${tone}`}>{STATUS_LABEL[status] || status}</span>;
}

function Checklist({ items, progress, onJump }) {
  return (
    <aside className="panel onb-checklist" aria-label="Setup checklist">
      <div className="panel-head">
        <h3>Getting started</h3>
        <span className="muted" aria-live="polite">
          {progress.done} of {progress.total} done
        </span>
      </div>
      <div
        className="onb-bar"
        role="progressbar"
        aria-label="Setup progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress.percent}
      >
        <span style={{ width: `${progress.percent}%` }} />
      </div>
      <ol className="onb-checklist-items">
        {items.map((item) => (
          <li key={item.id}>
            <button type="button" className="onb-link" onClick={() => onJump(item.screen)}>
              {item.title}
            </button>
            <span className="onb-meta">
              <StatusBadge status={item.status} />
              {item.required ? <span className="badge locked">Required</span> : <span className="muted">Optional</span>}
            </span>
          </li>
        ))}
      </ol>
      <p className="subtle">
        “Verified” means the data exists. “Reviewed” means you confirmed it. Steps we cannot check are marked as such.
      </p>
    </aside>
  );
}

function SkipControl({ item, busy, onAction }) {
  if (!item.skippable) return null;
  if (item.status === "skipped") {
    return (
      <button type="button" className="btn ghost" disabled={busy} onClick={() => onAction({ action: "unskip", step: item.id })}>
        Undo skip
      </button>
    );
  }
  if (item.done) return null;
  return (
    <button type="button" className="btn ghost" disabled={busy} onClick={() => onAction({ action: "skip", step: item.id })}>
      Skip this step
    </button>
  );
}

function WelcomeStep({ started, busy, onStart, onDismiss }) {
  const areas = [
    ["Enterprise knowledge and search", "Ask questions of your documents and get answers with sources."],
    ["Product and BOM intelligence", "Compare revisions and see what a change touches."],
    ["Engineering and digital thread", "Follow requirements, parts and changes end to end."],
    ["Manufacturing and quality", "Spot recurring issues and supplier risk."],
    ["AI Copilot and agents", "Get help with tasks, with people approving what matters."],
    ["Predictive intelligence", "See likely risks with the reasons behind them."],
  ];
  return (
    <>
      <p className="onb-tagline">Deep PLM expertise + AI-driven innovation.</p>
      <p>
        Welcome to the Hiindsight Enterprise AI Platform. This short guide helps you set up your company, confirm who can do
        what, see which capabilities are switched on, and get your first data in. Most steps take a minute.
      </p>
      <div className="onb-cards">
        {areas.map(([title, text]) => (
          <div key={title} className="panel">
            <h4>{title}</h4>
            <p className="muted">{text}</p>
          </div>
        ))}
      </div>
      <h3>How setup works</h3>
      <ol className="onb-steps-list">
        <li>Set up your company and its structure. <strong>Required</strong></li>
        <li>Review your administrator permissions and add users. <strong>Review is required</strong></li>
        <li>Review the available modules. <strong>Required</strong></li>
        <li>Get data in: documents, product and quality information. Optional</li>
        <li>Finish. You can come back to the checklist at any time.</li>
      </ol>
      <div className="onb-actions">
        <button type="button" className="btn" disabled={busy} onClick={onStart}>
          {started ? "Continue setup" : "Start setup"}
        </button>
        <button type="button" className="btn ghost" disabled={busy} onClick={onDismiss}>
          Not now — go to the dashboard
        </button>
      </div>
    </>
  );
}

function OrganizationStep({ tenant, items, busy, onChanged, onAction }) {
  const [levels, setLevels] = useState([]);
  const [path, setPath] = useState("");
  const [orgs, setOrgs] = useState({ loading: true, error: "", items: [] });
  const [form, setForm] = useState({ kind: "", name: "", code: "", parent_id: "", description: "" });
  const [codeTouched, setCodeTouched] = useState(false);
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState({});
  const [created, setCreated] = useState("");
  const [saving, setSaving] = useState(false);

  const loadOrgs = useCallback(() => {
    setOrgs((o) => ({ ...o, loading: true, error: "" }));
    return iam
      .orgs("?pageSize=100")
      .then((r) => setOrgs({ loading: false, error: "", items: r.items || [] }))
      .catch((e) => setOrgs({ loading: false, error: e.message, items: [] }));
  }, []);

  useEffect(() => {
    loadOrgs();
    iam
      .hierarchy()
      .then((h) => {
        const usable = (h.levels || []).filter((l) => l.active !== 0 && l.active !== false && l.code !== "tenant" && l.code !== "organization");
        setLevels(usable);
        setPath(h.path || "");
        setForm((f) => ({ ...f, kind: f.kind || (usable.find((l) => TOP_KINDS.includes(l.code)) || usable[0] || {}).code || "" }));
      })
      .catch(() => {});
  }, [loadOrgs]);

  const structure = orgs.items.filter((o) => o.kind !== "tenant");
  const parentOptions = orgs.items;
  const companyItem = items.find((i) => i.id === "org_company");
  const structureItem = items.find((i) => i.id === "org_structure");

  function defaultParent(kind, list) {
    if (TOP_KINDS.includes(kind)) return String(tenant.id);
    const top = list.find((o) => TOP_KINDS.includes(o.kind) && o.status === "active");
    return top ? String(top.id) : "";
  }

  useEffect(() => {
    if (!form.kind || orgs.loading) return;
    setForm((f) => (f.parent_id ? f : { ...f, parent_id: defaultParent(f.kind, orgs.items) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.kind, orgs.loading]);

  function setName(name) {
    setForm((f) => ({ ...f, name, code: codeTouched ? f.code : slug(name) }));
  }

  async function submit(e) {
    e.preventDefault();
    setError("");
    setFieldErrors({});
    setCreated("");
    if (!form.name.trim()) return setError("Enter a name.");
    if (!form.code.trim()) return setError("Enter a short code (letters, numbers and dashes).");
    if (!form.kind) return setError("Choose what kind of organization this is.");
    if (!form.parent_id) return setError("Choose where it belongs.");
    setSaving(true);
    try {
      await iam.createOrganization({
        name: form.name.trim(),
        code: form.code.trim(),
        kind: form.kind,
        parent_id: Number(form.parent_id),
        description: form.description.trim(),
      });
      setCreated(`Created ${form.name.trim()}.`);
      setForm((f) => ({ ...f, name: "", code: "", description: "", parent_id: "" }));
      setCodeTouched(false);
      await Promise.all([loadOrgs(), onChanged()]);
    } catch (err) {
      const n = normalizeError(err, { method: "POST" });
      setFieldErrors(n.fields);
      setError(formatError(err, { method: "POST" }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <p>
        Your tenant is <strong>{tenant.name}</strong>. The tenant is your security boundary and is managed by platform
        administrators, so it cannot be changed here. Build your company underneath it.
      </p>
      {path ? <p className="subtle">Structure levels in your environment: {path}</p> : null}

      <div className="split">
        <div className="panel">
          <div className="panel-head">
            <h3>Add to your organization</h3>
            <span className="badge locked">Company is required</span>
          </div>
          <form onSubmit={submit} noValidate>
            <label className="field">
              <span>Type <em className="onb-req">required</em></span>
              <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value, parent_id: defaultParent(e.target.value, orgs.items) })}>
                {levels.map((l) => (
                  <option key={l.code} value={l.code}>{l.name}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Name <em className="onb-req">required</em></span>
              <input
                value={form.name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="organization"
                aria-invalid={fieldErrors.name ? "true" : undefined}
                aria-describedby={fieldErrors.name ? "onb-name-error" : undefined}
              />
              <FieldError id="onb-name-error" message={fieldErrors.name} />
            </label>
            <label className="field">
              <span>Short code <em className="onb-req">required</em></span>
              <input
                value={form.code}
                onChange={(e) => {
                  setCodeTouched(true);
                  setForm({ ...form, code: e.target.value });
                }}
                spellCheck={false}
                aria-invalid={fieldErrors.code ? "true" : undefined}
                aria-describedby={fieldErrors.code ? "onb-code-error" : undefined}
              />
              <FieldError id="onb-code-error" message={fieldErrors.code} />
            </label>
            <label className="field">
              <span>Belongs to <em className="onb-req">required</em></span>
              <select value={form.parent_id} onChange={(e) => setForm({ ...form, parent_id: e.target.value })}>
                <option value="">Choose…</option>
                {parentOptions.map((o) => (
                  <option key={o.id} value={o.id}>{o.name} ({o.kind})</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Description <em className="onb-opt">optional</em></span>
              <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </label>
            {error ? <div className="error" role="alert">{error}</div> : null}
            {created ? <div className="notice" role="status">{created}</div> : null}
            <button className="btn" disabled={saving || busy}>{saving ? "Saving…" : "Add"}</button>
          </form>
        </div>

        <div className="panel">
          <div className="panel-head"><h3>What you have so far</h3></div>
          {orgs.loading ? <p className="muted" role="status">Loading your organization…</p> : null}
          {orgs.error ? (
            <div className="error" role="alert">
              {orgs.error} <button type="button" className="btn ghost" onClick={loadOrgs}>Retry</button>
            </div>
          ) : null}
          {!orgs.loading && !orgs.error && !structure.length ? (
            <p className="muted">Nothing yet. Start with your company.</p>
          ) : null}
          {structure.length ? (
            <table>
              <thead><tr><th>Name</th><th>Type</th><th>Status</th></tr></thead>
              <tbody>
                {structure.map((o) => (
                  <tr key={o.id}>
                    <td>{o.name}</td>
                    <td>{o.kind}</td>
                    <td><span className={`badge ${o.status === "active" ? "active" : "inactive"}`}>{o.status}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          <p>
            {companyItem ? <StatusBadge status={companyItem.status} /> : null}{" "}
            {companyItem?.done ? "Company is set up." : "Add a company to finish this required step."}
          </p>
          <p>
            Business units, plants, sites and departments are optional. {structureItem ? <StatusBadge status={structureItem.status} /> : null}
          </p>
          {structureItem ? <SkipControl item={structureItem} busy={busy} onAction={onAction} /> : null}
          <p className="subtle">Need to edit or move something? Use <Link to="/organizations">Organizations</Link>.</p>
        </div>
      </div>
    </>
  );
}

function PeopleStep({ me, access, facts, items, busy, onAction }) {
  const roles = access?.roles || [];
  const review = items.find((i) => i.id === "admin_review");
  const usersItem = items.find((i) => i.id === "users");
  return (
    <>
      <div className="split">
        <div className="panel">
          <div className="panel-head"><h3>Your administrator profile</h3></div>
          <ul className="detail-list">
            <li>Name: {me.display_name}</li>
            <li>Username: {me.username}</li>
            {me.email ? <li>Email: {me.email}</li> : null}
            <li>Roles: {roles.length ? roles.map((r) => r.name || r.code).join(", ") : "none listed"}</li>
          </ul>
          <h4>What administrators are responsible for</h4>
          <ul>
            <li>Deciding who can sign in and what each person can do.</li>
            <li>Keeping roles to the minimum people need.</li>
            <li>Reviewing the audit log for sensitive changes.</li>
          </ul>
          <p className="subtle">
            Nothing here grants anyone extra access. Roles and permissions are managed in <Link to="/roles">Roles</Link> and{" "}
            <Link to="/permissions">Permissions</Link>.
          </p>
          <div className="onb-actions">
            <button
              type="button"
              className="btn"
              disabled={busy || review?.done}
              onClick={() => onAction({ action: "acknowledge", step: "admin_review" })}
            >
              {review?.done ? "Reviewed" : "I have reviewed my administrator permissions"}
            </button>
            {review ? <StatusBadge status={review.status} /> : null}
          </div>
        </div>

        <div className="panel">
          <div className="panel-head"><h3>Users and groups</h3><span className="muted">Optional</span></div>
          <ul className="detail-list">
            <li>Active users in your tenant: {facts.users}</li>
            <li>Groups: {facts.groups}</li>
          </ul>
          <p>
            Users are created by an administrator, who sets an initial password. Email invitations are not available yet,
            and password resets are completed by an administrator.
          </p>
          <div className="onb-actions">
            <Link className="btn secondary" to="/users">Add users</Link>
            <Link className="btn ghost" to="/groups">Manage groups</Link>
            <Link className="btn ghost" to="/roles">Review roles</Link>
          </div>
          <p>
            {usersItem ? <StatusBadge status={usersItem.status} /> : null}{" "}
            {usersItem?.done ? "You have added colleagues." : "You are the only active user so far."}
          </p>
          {usersItem ? <SkipControl item={usersItem} busy={busy} onAction={onAction} /> : null}
        </div>
      </div>
    </>
  );
}

function ModulesStep({ deployment, ai, items, busy, onAction }) {
  const features = deployment?.features || null;
  const review = items.find((i) => i.id === "modules_review");
  const dataLabel = { ready: "Has data", "needs-data": "Needs data", unknown: "Data not checked" };
  return (
    <>
      <p>
        These are the capabilities in your environment
        {deployment?.edition ? <> (edition: <strong>{deployment.edition}</strong>)</> : null}. Which modules are included is set
        by your deployment edition, which platform administrators manage.
      </p>
      {ai.loading ? <p className="muted" role="status">Checking the AI service…</p> : null}
      {!ai.loading && !ai.reachable ? (
        <div className="notice" role="status">
          The AI service did not answer, so AI modules are shown as unavailable. Ask your platform administrator to check it.
        </div>
      ) : null}
      {!ai.loading && ai.reachable && ai.mockOnly ? (
        <div className="notice" role="status">
          The AI service is using a built-in demonstration model, not a customer language model. Answers will be placeholders
          until a model provider is configured by your platform administrator.
        </div>
      ) : null}
      {MODULE_CATEGORIES.map((category) => (
        <section key={category.id} className="onb-category" aria-labelledby={`cat-${category.id}`}>
          <h3 id={`cat-${category.id}`}>{category.title}</h3>
          <div className="onb-cards">
            {category.modules.map((module) => {
              const avail = moduleAvailability(module, { features, aiReachable: ai.reachable && !ai.loading });
              const data = moduleDataState(module, ai.loading ? null : ai);
              return (
                <div key={module.id} className="panel">
                  <div className="panel-head">
                    <h4>{module.name}</h4>
                    <span className={`badge ${avail.state === "available" ? "active" : "inactive"}`}>{avail.label}</span>
                  </div>
                  <p>{module.purpose}</p>
                  {module.setup ? <p className="subtle">First setup: {module.setup}</p> : null}
                  {data ? <p className="subtle">{dataLabel[data]}</p> : null}
                  {avail.detail ? <p className="subtle">{avail.detail}</p> : null}
                  {avail.state === "available" ? <Link to={module.to}>Open {module.name}</Link> : null}
                </div>
              );
            })}
          </div>
        </section>
      ))}
      <div className="onb-actions">
        <button
          type="button"
          className="btn"
          disabled={busy || review?.done}
          onClick={() => onAction({ action: "acknowledge", step: "modules_review" })}
        >
          {review?.done ? "Reviewed" : "I have reviewed the available modules"}
        </button>
        {review ? <StatusBadge status={review.status} /> : null}
      </div>
    </>
  );
}

function DataStep({ ai, items, busy, onAction }) {
  const byId = Object.fromEntries(items.map((i) => [i.id, i]));
  const cards = [
    {
      id: "knowledge_source",
      title: "Upload engineering documents",
      text: "Create a knowledge source, upload files and indexing starts automatically. Check progress under Indexing jobs.",
      links: [
        ["/ai/knowledge", "Knowledge sources"],
        ["/ai/jobs", "Indexing jobs"],
      ],
    },
    {
      id: "product_data",
      title: "Explore product and BOM data",
      text: "Browse items, BOMs and structures, and compare revisions.",
      links: [["/ai/product", "Product & BOM"]],
    },
    {
      id: "quality_data",
      title: "Review manufacturing and quality information",
      text: "See plants, processes, quality issues and inspections.",
      links: [["/ai/manufacturing-quality", "Manufacturing & quality"]],
    },
    {
      id: "assistant",
      title: "Ask the AI Knowledge Assistant",
      text: "Ask a question about your documents. Answers show their sources, or say when there is not enough evidence.",
      links: [["/ai/chat", "Open Copilot"]],
    },
    {
      id: "use_case",
      title: "Try a business scenario",
      text: "For example, compare two BOM revisions to see what changed.",
      links: [["/ai/product", "Open Product & BOM"]],
    },
  ];
  return (
    <>
      {ai.loading ? <p className="muted" role="status">Checking what data is already available…</p> : null}
      {!ai.loading && !ai.reachable ? (
        <div className="notice" role="status">
          The AI service did not answer, so these steps cannot be checked right now. You can still open the pages once the
          service is available.
        </div>
      ) : null}
      <div className="onb-cards">
        {cards.map((card) => {
          const item = byId[card.id];
          return (
            <div key={card.id} className="panel">
              <div className="panel-head">
                <h4>{card.title}</h4>
                {item ? <StatusBadge status={item.status} /> : null}
              </div>
              <p>{card.text}</p>
              <div className="onb-actions">
                {card.links.map(([to, label]) => (
                  <Link key={to + label} className="btn secondary" to={to}>{label}</Link>
                ))}
                {item ? <SkipControl item={item} busy={busy} onAction={onAction} /> : null}
              </div>
            </div>
          );
        })}
        <div className="panel">
          <div className="panel-head"><h4>Sample data</h4><span className="badge inactive">Not in the console</span></div>
          <p>
            Demonstration data is loaded by an administrator with the demo scripts described in{" "}
            <code>ai-platform/docs/DEMO_PILOT.md</code>. It cannot be loaded from this screen, and it must never be loaded into a
            production tenant.
          </p>
        </div>
      </div>
      <p className="subtle">
        Bulk import of existing product or quality data is handled by <Link to="/data-exchange">Import &amp; export</Link>.
      </p>
    </>
  );
}

function FinishStep({ server, items, progress, busy, onAction, onJump, onDashboard }) {
  const remaining = recommendedRemaining(items);
  const requiredOpen = items.filter((i) => i.required && !i.done);
  const done = items.filter((i) => i.done);
  if (server.completed) {
    return (
      <>
        <div className="notice" role="status">
          <strong>Setup complete.</strong> Your company is set up and the required reviews are done.
        </div>
        <h3>What you have set up</h3>
        <ul>
          {done.map((i) => <li key={i.id}>{i.title} <StatusBadge status={i.status} /></li>)}
        </ul>
        {remaining.length ? (
          <>
            <h3>Recommended next</h3>
            <ul>
              {remaining.map((i) => (
                <li key={i.id}>
                  <button type="button" className="onb-link" onClick={() => onJump(i.screen)}>{i.title}</button>
                </li>
              ))}
            </ul>
          </>
        ) : <p>Nothing else is recommended right now.</p>}
        <p className="subtle">You can reopen this guide any time from “Getting started” in the menu.</p>
        <div className="onb-actions">
          <button type="button" className="btn" onClick={onDashboard}>Go to Dashboard</button>
          <button type="button" className="btn ghost" disabled={busy} onClick={() => onAction({ action: "reopen" })}>Reopen setup</button>
        </div>
      </>
    );
  }
  return (
    <>
      <p>{progress.done} of {progress.total} steps are done.</p>
      {requiredOpen.length ? (
        <>
          <h3>Still required</h3>
          <ul>
            {requiredOpen.map((i) => (
              <li key={i.id}>
                <button type="button" className="onb-link" onClick={() => onJump(i.screen)}>{i.title}</button>
              </li>
            ))}
          </ul>
        </>
      ) : <p>All required steps are done. Finish setup to continue.</p>}
      {remaining.length ? (
        <>
          <h3>Recommended, but optional</h3>
          <ul>
            {remaining.map((i) => (
              <li key={i.id}>
                <button type="button" className="onb-link" onClick={() => onJump(i.screen)}>{i.title}</button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <div className="onb-actions">
        <button type="button" className="btn" disabled={busy || requiredOpen.length > 0} onClick={() => onAction({ action: "complete" })}>
          Finish setup
        </button>
        <button type="button" className="btn ghost" disabled={busy} onClick={() => onAction({ action: "dismiss" }).then((next) => next && onDashboard())}>
          Finish later
        </button>
      </div>
    </>
  );
}

export default function OnboardingPage({ me, access, tenant, deployment }) {
  const navigate = useNavigate();
  const [load, setLoad] = useState({ loading: true, error: "", status: 0 });
  const [server, setServer] = useState(null);
  const [aiFacts, setAiFacts] = useState({ loading: true, reachable: false });
  const [screen, setScreen] = useState("welcome");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const headingRef = useRef(null);
  const resumed = useRef(false);

  const roles = access?.roles || [];
  const isAdmin = roles.some((r) => r.code === "platform.admin" || r.code === "iam.admin");

  const refresh = useCallback(async () => {
    const data = await iam.onboarding();
    setServer(data);
    return data;
  }, []);

  const loadAll = useCallback(() => {
    setLoad({ loading: true, error: "", status: 0 });
    refresh()
      .then(() => setLoad({ loading: false, error: "", status: 0 }))
      .catch((e) => setLoad({ loading: false, error: e.message, status: e.status || 0 }));
    setAiFacts({ loading: true, reachable: false });
    loadAiFacts()
      .then((facts) => setAiFacts({ ...facts, loading: false }))
      .catch(() => setAiFacts({ loading: false, reachable: false }));
  }, [refresh]);

  useEffect(() => {
    if (isAdmin && tenant) loadAll();
    else setLoad({ loading: false, error: "", status: 0 });
  }, [isAdmin, tenant?.id, loadAll]);

  const items = useMemo(() => (server ? deriveChecklist(server, aiFacts) : []), [server, aiFacts]);
  const progress = useMemo(() => progressOf(items), [items]);

  // Resume where the administrator left off, once, when the first answer arrives.
  useEffect(() => {
    if (!server || resumed.current) return;
    resumed.current = true;
    setScreen(server.completed ? "finish" : resumeScreen(items, Boolean(server.state?.started_at)));
  }, [server, items]);

  useEffect(() => {
    headingRef.current?.focus();
  }, [screen]);

  async function act(body) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await iam.onboardingAction(body);
      setServer(next);
      return next;
    } catch (e) {
      setError(e.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    const next = await act({ action: "start" });
    if (next) setScreen("organization");
  }

  async function dismissToDashboard() {
    const next = await act({ action: "dismiss" });
    if (next) navigate("/");
  }

  if (!isAdmin) {
    return (
      <>
        <div className="topbar"><div><h1>Getting started</h1></div></div>
        <div className="notice" role="status">
          Setup is for administrators. Ask your administrator if something is missing for you.
        </div>
      </>
    );
  }
  if (!tenant) {
    return (
      <>
        <div className="topbar"><div><h1>Getting started</h1></div></div>
        <div className="notice" role="status">Choose a tenant from the menu to set it up.</div>
      </>
    );
  }
  if (load.loading) {
    return <p className="muted" role="status">Loading your setup guide…</p>;
  }
  if (load.error || !server) {
    return (
      <>
        <div className="topbar"><div><h1>Getting started</h1></div></div>
        <div className="error" role="alert">
          {load.status === 403
            ? "You don't have permission to run setup for this tenant."
            : `We couldn't load your setup progress. ${load.error}`}
        </div>
        {load.status !== 403 ? <button type="button" className="btn" onClick={loadAll}>Try again</button> : null}
      </>
    );
  }

  const index = SCREENS.findIndex((s) => s.id === screen);
  const current = SCREENS[index] || SCREENS[0];
  const titles = {
    welcome: "Welcome to the Hiindsight Enterprise AI Platform",
    organization: "Set up your organization",
    people: "People and access",
    modules: "Your modules",
    data: "Getting data in",
    finish: "Review and finish",
  };
  const screenDone = (id) => {
    const mine = items.filter((i) => i.screen === id && i.verify !== "none");
    return mine.length > 0 && mine.every((i) => i.done || i.status === "skipped");
  };

  return (
    <>
      <div className="topbar">
        <div>
          <div className="brand">Hiindsight Enterprise AI Platform</div>
          <h1 ref={headingRef} tabIndex={-1}>{titles[current.id]}</h1>
          <p className="sub">Step {index + 1} of {SCREENS.length}: {current.label}</p>
        </div>
      </div>

      <nav aria-label="Setup steps" className="onb-stepper">
        <ol>
          {SCREENS.map((s, i) => (
            <li key={s.id}>
              <button
                type="button"
                className={`onb-step ${s.id === screen ? "current" : ""} ${screenDone(s.id) ? "done" : ""}`}
                aria-current={s.id === screen ? "step" : undefined}
                onClick={() => setScreen(s.id)}
              >
                <span className="onb-num" aria-hidden="true">{screenDone(s.id) ? "✓" : i + 1}</span>
                {s.label}
              </button>
            </li>
          ))}
        </ol>
      </nav>

      {error ? <div className="error" role="alert">{error}</div> : null}
      {notice ? <div className="notice" role="status">{notice}</div> : null}

      <div className="onb-layout">
        <section className="onb-main" aria-labelledby="onb-screen-title">
          <span id="onb-screen-title" className="sr-only">{titles[current.id]}</span>
          {current.id === "welcome" ? (
            <WelcomeStep started={Boolean(server.state?.started_at)} busy={busy} onStart={start} onDismiss={dismissToDashboard} />
          ) : null}
          {current.id === "organization" ? (
            <OrganizationStep tenant={tenant} items={items} busy={busy} onChanged={refresh} onAction={act} />
          ) : null}
          {current.id === "people" ? (
            <PeopleStep me={me} access={access} facts={server.facts} items={items} busy={busy} onAction={act} />
          ) : null}
          {current.id === "modules" ? (
            <ModulesStep deployment={deployment} ai={aiFacts} items={items} busy={busy} onAction={act} />
          ) : null}
          {current.id === "data" ? <DataStep ai={aiFacts} items={items} busy={busy} onAction={act} /> : null}
          {current.id === "finish" ? (
            <FinishStep
              server={server}
              items={items}
              progress={progress}
              busy={busy}
              onAction={act}
              onJump={setScreen}
              onDashboard={() => navigate("/")}
            />
          ) : null}

          <div className="onb-nav">
            <button type="button" className="btn ghost" disabled={index <= 0} onClick={() => setScreen(SCREENS[index - 1].id)}>
              Back
            </button>
            <button type="button" className="btn secondary" disabled={index >= SCREENS.length - 1} onClick={() => setScreen(SCREENS[index + 1].id)}>
              Next
            </button>
          </div>
        </section>

        <Checklist items={items} progress={progress} onJump={setScreen} />
      </div>
    </>
  );
}
