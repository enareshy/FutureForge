import React, { useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { WARNINGS, buildScheduleBody, canMove, conflictText, toLocalInput } from "./model.js";

// Place an operation, or move one: when it starts and which resources it books. The end is the server's to compute from the work centre's
// calendar. Moving replaces the operation's own bookings, all or nothing, so a clash changes nothing.

const nextHour = () => {
  const d = new Date();
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return d.toISOString();
};

export default function ScheduleEditor({ target, resources, onDone, onClose, embedded = false }) {
  const feedback = useFeedback();
  const item = target.item;
  const scheduled = target.kind === "scheduled";
  const editable = !scheduled || canMove(item);
  const [start, setStart] = useState(toLocalInput(scheduled ? item.start : nextHour()));
  const [ids, setIds] = useState(() => new Set((scheduled ? (item.resources || []).map((r) => r.id) : item.default_resource_ids || []).map(Number)));
  const [allowOverlap, setAllowOverlap] = useState(false);
  const [problems, setProblems] = useState([]);
  const [error, setError] = useState(null);
  const [warnings, setWarnings] = useState([]);
  const [busy, setBusy] = useState(false);

  const toggle = (id) =>
    setIds((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const run = async (fn, message) => {
    setBusy(true);
    setError(null);
    setWarnings([]);
    try {
      const res = await fn();
      feedback.success(message);
      setWarnings((res?.warnings || []).map((w) => WARNINGS[w] || w));
      await onDone(res);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const apply = () => {
    const built = buildScheduleBody({ start, resourceIds: [...ids], allowOverlap });
    setProblems(built.errors || []);
    if (!built.errors) run(() => mes.schedule(item.work_order, item.operation, built.body), scheduled ? "Moved." : "Scheduled.");
  };

  const byType = (resources || []).reduce((acc, r) => {
    (acc[r.resource_type] = acc[r.resource_type] || []).push(r);
    return acc;
  }, {});

  return (
    <section className={embedded ? "gt-editor flex flex-col gap-3" : "panel gt-editor"} aria-label={`Schedule ${item.work_order} ${item.operation}`}>
      {embedded ? (
        <p className="m-0 text-base font-semibold">{item.operation_name}</p>
      ) : (
        <div className="panel-head">
          <h3>
            {item.work_order} · {item.operation} {item.operation_name}
          </h3>
          <button type="button" className="btn ghost" onClick={onClose}>
            Close
          </button>
        </div>
      )}
      <p className="muted">
        {item.quantity} {item.uom} · {Math.round(item.planned_minutes)} minutes planned{item.work_centre ? ` · ${item.work_centre}` : ""}
        {item.due_date ? ` · order due ${item.due_date}` : ""}
        {scheduled ? ` · now ${toLocalInput(item.start).replace("T", " ")} to ${toLocalInput(item.end).replace("T", " ")}` : ""}
      </p>
      {!editable ? <p className="muted">This operation is {String(item.status).toLowerCase().replace("_", " ")}, so it can no longer be moved.</p> : null}
      {!scheduled && item.needs?.length ? (
        <p className="muted">
          Needs: {item.needs.map((n) => n.resource_code || `${n.quantity} ${n.resource_type.toLowerCase()}${n.skill ? ` (${n.skill})` : ""}`).join(", ")}
        </p>
      ) : null}
      <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
      {error && conflictText(error) ? <p className="sf-errors">{conflictText(error)}</p> : null}
      {warnings.length ? (
        <ul className="gt-warn" role="status">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}
      {editable ? (
        <>
          <div className="row">
            <label className="field">
              <span>Starts</span>
              <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
            </label>
            <label className="sf-check">
              <input type="checkbox" checked={allowOverlap} onChange={(e) => setAllowOverlap(e.target.checked)} /> May overlap the operation before it
            </label>
          </div>
          <fieldset className="gt-resources">
            <legend>Book these resources</legend>
            {Object.entries(byType).map(([type, list]) => (
              <div key={type} className="gt-group">
                <strong>{type.toLowerCase()}</strong>
                {list.map((r) => (
                  <label key={r.id} className="sf-check">
                    <input type="checkbox" checked={ids.has(Number(r.id))} onChange={() => toggle(Number(r.id))} /> {r.code} <span className="muted">{r.name}</span>
                  </label>
                ))}
              </div>
            ))}
          </fieldset>
          {problems.length ? (
            <ul className="sf-errors" role="alert">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          ) : null}
          <div className="sf-actions">
            <button type="button" className="btn" disabled={busy} onClick={apply}>
              {scheduled ? "Move" : "Schedule"}
            </button>
            {scheduled ? (
              <button type="button" className="btn ghost" disabled={busy} onClick={() => run(() => mes.unschedule(item.work_order, item.operation), "Unscheduled.")}>
                Unschedule
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
