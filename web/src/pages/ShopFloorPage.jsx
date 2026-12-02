import React, { useCallback, useEffect, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import OperationPanel from "../shopfloor/OperationPanel.jsx";
import { STATE_LABEL, formatMinutes, stateOf } from "../shopfloor/model.js";

// The operator's terminal: the operations assigned to the signed-in user, and for the one they open, what they need to do it and the
// buttons for where it stands (start, pause, record material and measurements, end). It works on a shared terminal because signing in is
// as oneself: a PIN or a badge scan signs in as that user, and everything is recorded under that name. Touch-sized controls, no hover.

const keyOf = (item) => `${item.work_order}/${item.operation}`;

function useMyWork() {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    mes
      .myWork()
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
  }, [nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

// What happened when an operation was ended: what was made, what the machine counted, and the follow-ups.
function EndedPanel({ result, onClose }) {
  const feedback = useFeedback();
  const [error, setError] = useState(null);
  const [password, setPassword] = useState("");
  const [signed, setSigned] = useState(false);
  const [nc, setNc] = useState(null);
  const execution = result.execution;
  const act = async (fn, after) => {
    setError(null);
    try {
      after(await fn());
    } catch (e) {
      setError(e);
    }
  };
  return (
    <section className="panel sf-ended" aria-label="Operation ended">
      <div className="panel-head">
        <h3>
          Ended: {execution.work_order} {execution.operation}
        </h3>
        <button type="button" className="btn ghost" onClick={onClose}>
          Close
        </button>
      </div>
      <p>
        Accepted <strong>{execution.qty_accepted}</strong>, rejected <strong>{execution.qty_rejected}</strong> in {formatMinutes(execution.run_minutes)}
        {execution.time_source === "MANUAL" ? " (times entered by hand)" : ""}. Operation {String(result.operation_status).toLowerCase().replace("_", " ")}; work order {String(result.work_order_status).toLowerCase().replace("_", " ")}.
      </p>
      {result.serials?.length ? <p>Serial numbers: {result.serials.map((s) => s.serial_number).join(", ")}</p> : null}
      {result.lots?.length ? <p>Lots: {result.lots.map((l) => `${l.lot_number} (${l.quantity_remaining})`).join(", ")}</p> : null}
      {execution.machine_counts ? (
        <p className="muted">
          The machine counted {execution.machine_counts.good} good and {execution.machine_counts.bad} bad.
        </p>
      ) : null}
      {result.nonconforming_measurements > 0 ? <p className="sf-out">{result.nonconforming_measurements} measurement(s) were out of tolerance.</p> : null}
      <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
      <div className="row">
        {!signed && !result.item?.activity_kind?.requires_buyoff ? (
          <>
            <label className="field">
              <span>Sign off this job with your password</span>
              <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
            <button
              type="button"
              className="btn secondary"
              disabled={!password}
              onClick={() =>
                act(
                  () => mes.sign(execution.id, { kind: "OPERATOR", password }),
                  () => {
                    setSigned(true);
                    setPassword("");
                    feedback.success("Signed off.");
                  }
                )
              }
            >
              Sign off
            </button>
          </>
        ) : (
          <span className="badge active">{signed || result.item?.activity_kind?.requires_buyoff ? "Signed off" : ""}</span>
        )}
        {result.non_conformance_suggested && !nc ? (
          <button
            type="button"
            className="btn secondary"
            onClick={() =>
              act(
                () => mes.raiseNonConformance(execution.id, {}),
                (res) => {
                  setNc(res.issue);
                  feedback.success("Non-conformance raised.");
                }
              )
            }
          >
            Raise a non-conformance
          </button>
        ) : null}
        {nc ? <span className="badge locked">Non-conformance {nc.code}</span> : null}
      </div>
    </section>
  );
}

export default function ShopFloorPage() {
  const { status, data, error, reload } = useMyWork();
  const [selected, setSelected] = useState(null);
  const [result, setResult] = useState(null);
  const items = data?.items || [];
  const current = items.find((i) => keyOf(i) === selected) || null;

  // A single open execution is the one to show: an operator has one at a time.
  useEffect(() => {
    if (selected || !items.length) return;
    const running = items.find((i) => i.open_execution);
    if (running) setSelected(keyOf(running));
  }, [items, selected]);

  return (
    <div className="sf-page">
      <div className="page-head">
        <div>
          <h2>Shop floor</h2>
          <p className="muted">Your operations{data?.operator?.username ? `, ${data.operator.username}` : ""}. Start one, record what you use and measure, then end it.</p>
        </div>
        <button type="button" className="btn ghost" onClick={reload}>
          Refresh
        </button>
      </div>
      {result ? <EndedPanel result={result} onClose={() => setResult(null)} /> : null}
      <DataState loading={status === "loading"} error={error} hasData={items.length > 0} noun="operations" emptyTitle="Nothing assigned to you" emptyMessage="When a planner books you on an operation of a released work order, it appears here." onRetry={reload}>
        <ul className="sf-list" aria-label="Your operations">
          {items.map((item) => {
            const state = stateOf(item);
            return (
              <li key={keyOf(item)}>
                <button type="button" className={`sf-card ${state}${keyOf(item) === selected ? " selected" : ""}`} aria-pressed={keyOf(item) === selected} onClick={() => setSelected(keyOf(item))}>
                  <span className="sf-card-title">
                    {item.work_order} · {item.operation}
                  </span>
                  <span>{item.operation_name}</span>
                  <span className="muted">
                    {item.quantity} {item.uom} · {item.planned_duration}
                    {item.planned_start ? ` · ${item.planned_start.slice(0, 16).replace("T", " ")}` : ""}
                  </span>
                  <span className={`badge ${state === "blocked" ? "locked" : state === "ready" ? "active" : "pending"}`}>{STATE_LABEL[state]}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </DataState>
      {current ? (
        <OperationPanel
          key={keyOf(current)}
          item={current}
          onChanged={async () => reload()}
          onEnded={(res) => {
            setResult(res);
            setSelected(null);
          }}
        />
      ) : items.length ? (
        <p className="muted">Choose an operation to see what to do.</p>
      ) : null}
    </div>
  );
}
