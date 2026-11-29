import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { normalizeError } from "../errors.js";

// Transient feedback ("toasts") for the whole console.
//
//   const feedback = useFeedback();
//   feedback.success("Saved");
//   feedback.failure(err);                // any error from api.js / aiApi.js
//   feedback.partial({ done: 8, failed: 2, message: "..." });
//
// The same failure reported repeatedly (a retry loop, several panels failing for
// one outage) shows once with a count instead of stacking. Persistent problems
// belong in <ErrorNotice>, not in a toast.

const FeedbackContext = createContext(null);

const DURATION_MS = { success: 4000, info: 6000, warning: 9000, error: 10000 };
const MAX_VISIBLE = 4;

// Outside a provider (unit tests, isolated renders) feedback calls do nothing.
const NOOP = Object.freeze({
  notify: () => null,
  success: () => null,
  info: () => null,
  warning: () => null,
  error: () => null,
  failure: () => null,
  partial: () => null,
  dismiss: () => {},
});

export function useFeedback() {
  return useContext(FeedbackContext) || NOOP;
}

export function FeedbackProvider({ children, durations }) {
  const [toasts, setToasts] = useState([]);
  // The list lives in a ref so de-duplication and timers never depend on when React
  // decides to run a state updater; state only mirrors it for rendering.
  const listRef = useRef([]);
  const timers = useRef(new Map());
  const nextId = useRef(1);
  const limits = { ...DURATION_MS, ...durations };

  const commit = useCallback((next) => {
    listRef.current = next;
    setToasts(next);
  }, []);

  const clearTimer = useCallback((id) => {
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
  }, []);

  const dismiss = useCallback(
    (id) => {
      clearTimer(id);
      commit(listRef.current.filter((t) => t.id !== id));
    },
    [clearTimer, commit]
  );

  const arm = useCallback(
    (id, ms) => {
      clearTimer(id);
      if (ms > 0) timers.current.set(id, setTimeout(() => dismiss(id), ms));
    },
    [clearTimer, dismiss]
  );

  const notify = useCallback(
    ({ type = "info", title = "", message = "", requestId, key, duration }) => {
      const dedupeKey = key || `${type}|${title}|${message}`;
      const ms = duration ?? limits[type] ?? limits.info;
      const list = listRef.current;
      const same = list.find((t) => t.key === dedupeKey);
      if (same) {
        commit(list.map((t) => (t.id === same.id ? { ...t, count: t.count + 1, ms } : t)));
        arm(same.id, ms);
        return dedupeKey;
      }
      const id = nextId.current++;
      const next = [...list, { id, key: dedupeKey, type, title, message, requestId, count: 1, ms }];
      for (const dropped of next.slice(0, Math.max(0, next.length - MAX_VISIBLE))) clearTimer(dropped.id);
      commit(next.slice(-MAX_VISIBLE));
      arm(id, ms);
      return dedupeKey;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [arm, clearTimer, commit]
  );

  useEffect(
    () => () => {
      for (const timer of timers.current.values()) clearTimeout(timer);
      timers.current.clear();
    },
    []
  );

  // Hovering or focusing a toast holds it open (so it can be read or its reference copied);
  // leaving restarts the normal countdown.
  const hold = useCallback((id) => clearTimer(id), [clearTimer]);
  const release = useCallback(
    (id) => {
      const t = listRef.current.find((x) => x.id === id);
      if (t) arm(id, t.ms);
    },
    [arm]
  );

  const api = useMemo(
    () => ({
      notify,
      success: (message, opts = {}) => notify({ type: "success", title: opts.title || "Done", message, key: opts.key }),
      info: (message, opts = {}) => notify({ type: "info", title: opts.title || "For your information", message, key: opts.key }),
      warning: (message, opts = {}) => notify({ type: "warning", title: opts.title || "Heads up", message, key: opts.key }),
      error: (message, opts = {}) =>
        notify({ type: "error", title: opts.title || "Something went wrong", message, requestId: opts.requestId, key: opts.key }),
      // Describes any thrown error the same way everywhere. Cancellations are not reported.
      failure: (err, ctx) => {
        const n = normalizeError(err, ctx);
        if (n.kind === "cancelled") return null;
        const parts = [n.message, n.action];
        if (n.outcome === "not_saved") parts.push("Nothing was saved.");
        if (n.outcome === "unknown") parts.push("We can't confirm whether it was saved.");
        return notify({
          type: n.severity === "info" ? "info" : n.severity,
          title: n.title,
          message: parts.filter(Boolean).join(" "),
          requestId: n.requestId,
          key: `${n.kind}|${n.code || n.status || ""}|${n.message}`,
        });
      },
      // Some of a batch worked and some did not: never reported as plain success or failure.
      partial: ({ done, failed, message = "" }) =>
        notify({
          type: "warning",
          title: "Partly done",
          message: `${done} succeeded, ${failed} failed.${message ? ` ${message}` : ""}`,
          key: `partial|${done}|${failed}|${message}`,
        }),
      dismiss,
    }),
    [notify, dismiss]
  );

  return (
    <FeedbackContext.Provider value={api}>
      {children}
      <div className="toast-region" role="region" aria-label="Notifications">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`toast toast-${t.type}`}
            role={t.type === "error" ? "alert" : "status"}
            onMouseEnter={() => hold(t.id)}
            onMouseLeave={() => release(t.id)}
            onFocus={() => hold(t.id)}
            onBlur={() => release(t.id)}
          >
            <div className="toast-body">
              {t.title ? <strong>{t.title}</strong> : null}
              {t.count > 1 ? <span className="toast-count" aria-label={`${t.count} times`}> ×{t.count}</span> : null}
              {t.message ? <p>{t.message}</p> : null}
              {t.requestId ? <p className="toast-ref mono">Reference: {t.requestId}</p> : null}
            </div>
            <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => dismiss(t.id)}>
              ×
            </button>
          </div>
        ))}
      </div>
    </FeedbackContext.Provider>
  );
}
