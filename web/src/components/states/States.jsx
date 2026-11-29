import React from "react";
import { Link } from "react-router-dom";
import ErrorNotice from "../ErrorNotice.jsx";
import { normalizeError } from "../../errors.js";

// Shared loading / empty / unavailable states.
//
// These only present what a caller already knows. They never decide who may see data or which action
// is allowed: callers pass `action` only when the user may perform it and the feature is entitled.
// Each state says one honest thing:
//
//   LoadingState      waiting for the server. No percentage: none is known.
//   EmptyState        kind="empty"        nothing exists yet
//                     kind="no-results"   a search or filter matched nothing
//                     kind="no-activity"  nothing has happened yet
//                     kind="not-configured" setup is needed before anything can appear
//   UnavailableState  the data can't be shown to this user or deployment (permission / edition). It is
//                     deliberately NOT an empty state and does not say whether any records exist.
//   DataState         picks between them (and ErrorNotice for failures) for one async region.

/** Waiting for data. `variant`: "inline" (default), "section" (reserves space) or "page". */
export function LoadingState({ what = "content", variant = "inline" }) {
  return (
    <div className={`state state-loading state-${variant}`} role="status" aria-busy="true">
      <span className="state-dots" aria-hidden="true" />
      <span>Loading {what}…</span>
    </div>
  );
}

const EMPTY_TITLES = {
  empty: "Nothing here yet",
  "no-results": "No matching results",
  "no-activity": "No activity yet",
  "not-configured": "Setup needed",
};

/**
 * `action` is an element (a button or link) the caller has already checked is allowed.
 * `live` announces the state to assistive tech - on for results that change after the user acts.
 */
export function EmptyState({ kind = "empty", title, message, action = null, live = false }) {
  return (
    <div className={`state state-empty state-${kind}`} role={live ? "status" : undefined}>
      <p className="state-title">{title || EMPTY_TITLES[kind]}</p>
      {message ? <p className="state-message muted">{message}</p> : null}
      {action ? <div className="state-action">{action}</div> : null}
    </div>
  );
}

/** Data the user or deployment can't have. Not an error to retry, and not "no records". */
export function UnavailableState({ reason = "permission", what = "this", plural = false, action = null }) {
  const edition = reason === "edition";
  return (
    <div className="state state-unavailable" role="note">
      <p className="state-title">{edition ? "Not available in this deployment" : "You don't have access to this"}</p>
      <p className="state-message muted">
        {edition
          ? `${cap(what)} ${plural ? "aren’t" : "isn’t"} included in your edition or ${plural ? "have" : "has"} been turned off for this deployment.`
          : `${cap(what)} ${plural ? "aren’t" : "isn’t"} available to your account. Ask your administrator if you need access.`}
      </p>
      {edition ? (
        <div className="state-action">
          <Link to="/edition">See what's included</Link>
        </div>
      ) : (
        action
      )}
    </div>
  );
}

function cap(text) {
  const t = String(text || "this");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Which kind of unavailable an error is, or null when it is an ordinary failure to retry. */
export function unavailableReason(error) {
  if (!error) return null;
  const kind = normalizeError(error).kind;
  if (kind === "forbidden") return "permission";
  if (kind === "not_entitled") return "edition";
  return null;
}

/**
 * One async region.
 *   loading + no data     -> LoadingState (initial load)
 *   loading + data        -> the data stays visible, marked busy (background refresh)
 *   error                 -> permission/edition => UnavailableState; anything else => ErrorNotice + retry
 *                            (an error is never shown as "nothing here")
 *   no data, not filtered -> EmptyState (kind "empty" or the `emptyKind` given)
 *   no data, filtered     -> EmptyState "no-results" with `onClearFilters`
 *   otherwise             -> children
 */
export function DataState({
  loading = false,
  error = null,
  hasData,
  isFiltered = false,
  noun = "items",
  emptyKind = "empty",
  emptyTitle,
  emptyMessage,
  emptyAction = null,
  onClearFilters,
  onRetry,
  variant = "section",
  suppressError = false,
  children,
}) {
  if (error && !hasData) {
    // The page shows this failure once, above all its lists; the list just must not claim to be empty.
    if (suppressError) return null;
    const reason = unavailableReason(error);
    if (reason) return <UnavailableState reason={reason} what={noun} />;
    return <ErrorNotice error={error} ctx={{ method: "GET" }} onRetry={onRetry} />;
  }
  if (loading && !hasData) return <LoadingState what={noun} variant={variant} />;
  if (!hasData) {
    if (isFiltered) {
      return (
        <EmptyState
          kind="no-results"
          live
          message={`No ${noun} match the current filters.`}
          action={
            onClearFilters ? (
              <button type="button" className="btn ghost" onClick={onClearFilters}>
                Clear filters
              </button>
            ) : null
          }
        />
      );
    }
    return <EmptyState kind={emptyKind} title={emptyTitle} message={emptyMessage || `There are no ${noun} yet.`} action={emptyAction} />;
  }
  return (
    <div aria-busy={loading || undefined}>
      {error ? <ErrorNotice error={error} ctx={{ method: "GET" }} onRetry={onRetry} compact /> : null}
      {loading ? <p className="state-refreshing muted" role="status">Refreshing…</p> : null}
      {children}
    </div>
  );
}
