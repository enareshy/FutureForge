import React from "react";
import { Link } from "react-router-dom";
import { DataState, LoadingState, UnavailableState } from "../components/states/States.jsx";
import { canManufacturing, canQuality } from "./model.js";

// Pieces shared by the Manufacturing and Quality workspaces.

/** Section of a workspace. Optional "see all" link goes to the existing page that owns the records. */
export function Panel({ title, to, linkLabel, children, id }) {
  return (
    <section className="panel mfq-panel" aria-labelledby={id}>
      <div className="panel-head">
        <h3 id={id}>{title}</h3>
        {to ? <Link to={to}>{linkLabel || "Open"}</Link> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * Links between the two workspaces. Only a workspace the server says this user can open is offered, so a
 * user with one responsibility sees no dead link and a user with both can move freely.
 */
export function WorkspaceSwitcher({ caps, current }) {
  const items = [
    canManufacturing(caps) && { key: "manufacturing", to: "/manufacturing", label: "Manufacturing" },
    canQuality(caps) && { key: "quality", to: "/quality", label: "Quality" },
  ].filter(Boolean);
  if (items.length < 2) return null;
  return (
    <nav className="mfq-switcher" aria-label="Workspaces">
      {items.map((i) => (
        <Link key={i.key} to={i.to} aria-current={i.key === current ? "page" : undefined} className={i.key === current ? "active" : ""}>
          {i.label}
        </Link>
      ))}
    </nav>
  );
}

/** A section's loader result (see workspace/useSection) rendered through the shared data states. */
export function SectionBody({ section, noun, hasData, emptyTitle, emptyMessage, children }) {
  if (section.status === "idle") return null;
  return (
    <DataState
      loading={section.status === "loading"}
      error={section.status === "error" || section.status === "forbidden" ? section.error : null}
      onRetry={section.reload}
      hasData={hasData}
      noun={noun}
      emptyTitle={emptyTitle}
      emptyMessage={emptyMessage}
    >
      {children}
    </DataState>
  );
}

/** Waiting for the capability check, or the workspace isn't available to this account. */
export function WorkspaceGate({ caps, allowed, what, children }) {
  if (caps.status === "loading" || caps.status === "idle") return <LoadingState what={`${what} workspace`} variant="page" />;
  if (caps.status === "error") return <SectionBody section={caps} noun={`${what} workspace`} hasData={false} />;
  if (!allowed) return <UnavailableState what={`The ${what} workspace`} />;
  return children;
}

export function Stat({ label, value, to }) {
  const body = (
    <>
      <dd>{value === null || value === undefined ? <span title="Not available" aria-label="Not available">—</span> : value}</dd>
      <dt>{label}</dt>
    </>
  );
  return <div className="ws-stat">{to ? <Link to={to} className="mfq-stat-link">{body}</Link> : body}</div>;
}
