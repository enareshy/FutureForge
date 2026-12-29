import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import OperationPanel from "../shopfloor/OperationPanel.jsx";
import { JobMission } from "../game/JobMission.tsx";
import { TerminalContext } from "../shopfloor/TerminalContext.js";
import { STATE_LABEL, formatMinutes, stateOf } from "../shopfloor/model.js";
import { applyQueue, describeAction, isNetworkError, loadCachedList, loadQueue, queueSummary, saveCachedList } from "../shopfloor/offline.js";
import { createTerminal } from "../shopfloor/terminal.js";
import { useFloorLive } from "../live/useLive.ts";
import { Badge, Button, Page } from "../ui/index.ts";
import { localStamp } from "../ui/time.ts";

// The operator's terminal: the operations assigned to the signed-in user, and for the one they open, what they need to do it and the
// buttons for where it stands (start, pause, record material and measurements, end). It works on a shared terminal because signing in is
// as oneself: a PIN or a badge scan signs in as that user, and everything is recorded under that name. Touch-sized controls, no hover.
// Without a network the terminal keeps working: what the operator does is kept on the device in order and sent when the network is back
// (the server corrects the device clock), and the last list of operations is shown from the device.

const keyOf = (item) => `${item.work_order}/${item.operation}`;
const FLUSH_MS = 30000;
const LAST_USER = "ff.shopfloor.lastUser";

const storageOf = () => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

function useOnline() {
  const [online, setOnline] = useState(typeof navigator === "undefined" || navigator.onLine !== false);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return online;
}

// The list from the server; when the network is gone, the last one kept on the device.
function useMyWork(storage, userHint) {
  const [state, setState] = useState({ status: "loading", data: null, error: null, cachedAt: null });
  const [nonce, setNonce] = useState(0);
  const hint = useRef(userHint);
  useEffect(() => {
    let live = true;
    mes
      .myWork()
      .then((data) => {
        if (!live) return;
        const id = data?.operator?.user_id;
        if (id != null && storage) {
          hint.current = id;
          storage.setItem(LAST_USER, String(id));
          saveCachedList(storage, id, data);
        }
        setState({ status: "ready", data, error: null, cachedAt: null });
      })
      .catch((error) => {
        if (!live) return;
        const id = hint.current ?? (storage ? Number(storage.getItem(LAST_USER)) || null : null);
        const cached = isNetworkError(error) && storage && id != null ? loadCachedList(storage, id) : null;
        if (cached?.data) setState({ status: "ready", data: cached.data, error: null, cachedAt: cached.saved_at });
        else setState((s) => ({ status: "error", data: s.data, error, cachedAt: null }));
      });
    return () => {
      live = false;
    };
  }, [nonce, storage]);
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
      {result.queued ? (
        <p role="status">
          Saved on this device: accepted <strong>{execution.qty_accepted}</strong>, rejected <strong>{execution.qty_rejected}</strong>. It will be sent when the network is back; the serial numbers, the sign-off and any non-conformance come after that.
        </p>
      ) : (
        <>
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
        </>
      )}
    </section>
  );
}

// What is waiting on the device, and what the server refused.
function OfflineBanner({ online, queue, onSend, onDismiss, cachedAt }) {
  const { waiting, failed } = queueSummary(queue);
  if (online && !waiting && !failed && !cachedAt) return null;
  return (
    <section className="panel sf-offline" aria-label="Network and saved work">
      {!online ? <p role="status"><strong>You are offline.</strong> Keep working: what you do is saved on this device, in order, and sent when the network is back.</p> : null}
      {online && cachedAt ? <p role="status">Showing the list saved on this device at {String(cachedAt).slice(11, 16)}; the server could not be reached.</p> : null}
      {waiting ? (
        <>
          <p>
            <strong>{waiting}</strong> action{waiting === 1 ? "" : "s"} waiting to be sent:
          </p>
          <ul className="sf-plain" aria-label="Waiting to be sent">
            {queue.filter((a) => !a.failed).map((a) => (
              <li key={a.client_id}>{describeAction(a)}</li>
            ))}
          </ul>
          <button type="button" className="btn secondary" disabled={!online} onClick={onSend}>
            Send now
          </button>
        </>
      ) : null}
      {failed ? (
        <div role="alert">
          <p className="sf-out">The server did not accept {failed} action{failed === 1 ? "" : "s"}:</p>
          <ul className="sf-plain" aria-label="Not accepted">
            {queue.filter((a) => a.failed).map((a) => (
              <li key={a.client_id}>
                {describeAction(a)}: {a.failed}{" "}
                <button type="button" className="btn ghost" onClick={() => onDismiss(a.client_id)}>
                  Dismiss
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

export default function ShopFloorPage({ me }) {
  const feedback = useFeedback();
  const storage = useMemo(storageOf, []);
  const online = useOnline();
  const { status, data, error, reload, cachedAt } = useMyWork(storage, me?.id ?? null);
  const [selected, setSelected] = useState(null);
  const [result, setResult] = useState(null);
  const userId = data?.operator?.user_id ?? me?.id ?? (storage ? Number(storage.getItem(LAST_USER)) || null : null);
  const [queue, setQueue] = useState(() => (storage && userId != null ? loadQueue(storage, userId) : []));
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useFloorLive((d) => { if (Number(d?.operator) !== Number(me?.id)) reloadRef.current(); }); // someone else's change to the floor; the operator's own are already on screen
  const feedbackRef = useRef(feedback);
  feedbackRef.current = feedback; // the sender must not change when the toast list does

  const terminal = useMemo(() => (userId != null && storage ? createTerminal({ api: mes, storage, userId, onChange: setQueue }) : null), [userId, storage]);
  useEffect(() => {
    if (terminal) setQueue(terminal.queue());
  }, [terminal]);

  // Send what is waiting: when the network comes back, on a timer, and on request.
  const send = useCallback(async () => {
    if (!terminal) return;
    const outcome = await terminal.flush();
    if (outcome.error && !isNetworkError(outcome.error)) feedbackRef.current.failure?.("The saved work could not be sent. Sign in again, then try again.");
    if (outcome.sent) {
      if (outcome.rejected) feedbackRef.current.warning?.(`${outcome.rejected} saved action(s) were not accepted by the server.`);
      else feedbackRef.current.success("Saved work sent.");
      reloadRef.current();
    }
  }, [terminal]);
  useEffect(() => {
    if (online) send();
  }, [online, send]);
  useEffect(() => {
    const t = setInterval(() => {
      if (terminal && terminal.queue().some((a) => !a.failed)) send();
    }, FLUSH_MS);
    return () => clearInterval(t);
  }, [terminal, send]);

  const items = useMemo(() => applyQueue(data?.items || [], queue), [data, queue]);
  const current = items.find((i) => keyOf(i) === selected) || null;

  // A single open execution is the one to show: an operator has one at a time.
  useEffect(() => {
    if (selected || !items.length) return;
    const running = items.find((i) => i.open_execution);
    if (running) setSelected(keyOf(running));
  }, [items, selected]);

  const TONE = { running: "info", paused: "attention", ready: "good", blocked: "alert" };
  const EDGE = { running: "border-l-accent", paused: "border-l-warn", ready: "border-l-ok", blocked: "border-l-danger" };

  return (
    <TerminalContext.Provider value={terminal}>
      <Page>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="m-0 text-2xl font-semibold">Shop floor</h1>
            <p className="m-0 mt-1 text-base text-muted">
              {data?.operator?.username ? <><span className="font-semibold text-foreground">{data.operator.username}</span>: </> : null}start an operation, record what you use and measure, then end it.
            </p>
          </div>
          <Button variant="secondary" size="large" onClick={reload}>Refresh</Button>
        </div>
        <OfflineBanner online={online} queue={queue} cachedAt={cachedAt} onSend={send} onDismiss={(id) => terminal?.dismiss(id)} />
        {result ? <EndedPanel result={result} onClose={() => setResult(null)} /> : null}
        {result ? <p className="m-0 text-base font-semibold text-ok" role="status" data-job-points>Job done: +1 for the shop-floor team.</p> : null}
        {/* D20: the first job as a mission card, with the terminal's own Start, Pause and End */}
        {terminal && items.length ? <JobMission item={items.find((i) => i.open_execution) ?? items[0]} terminal={terminal} onChanged={reload} onEnd={(it) => setSelected(keyOf(it))} /> : null}
        <div className={`grid items-start gap-4${items.length ? " xl:grid-cols-[minmax(300px,380px)_minmax(0,1fr)]" : ""}`}>
          <DataState loading={status === "loading"} error={error} hasData={items.length > 0} noun="operations" emptyTitle="Nothing assigned to you" emptyMessage="When a planner books you on an operation of a released work order, it appears here." onRetry={reload}>
            <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2 xl:grid-cols-1" aria-label="Your operations">
              {items.map((item) => {
                const state = stateOf(item);
                const on = keyOf(item) === selected;
                return (
                  <li key={keyOf(item)}>
                    <button
                      type="button"
                      aria-pressed={on}
                      onClick={() => setSelected(keyOf(item))}
                      className={`flex min-h-28 w-full cursor-pointer flex-col items-start gap-1.5 rounded-ui border border-l-[6px] border-solid bg-surface p-4 text-left text-foreground ${EDGE[state] || "border-l-border"} ${on ? "border-accent ring-2 ring-accent" : "border-border"}`}
                    >
                      <span className="flex w-full items-center justify-between gap-2">
                        <span className="text-lg font-semibold">{item.work_order} · {item.operation}</span>
                        <Badge tone={TONE[state] || "neutral"}>{STATE_LABEL[state]}</Badge>
                      </span>
                      <span className="text-base">{item.operation_name}</span>
                      <span className="text-sm text-muted">
                        {item.quantity} {item.uom} · {item.planned_duration}
                        {item.planned_start ? ` · ${localStamp(item.planned_start)}` : ""}
                      </span>
                      {item.open_execution?.offline ? <span className="text-sm font-semibold text-warn">Saved on this device</span> : null}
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
            <div className="flex min-h-40 items-center justify-center rounded-ui border border-dashed border-border p-6 text-center text-lg text-muted">Choose an operation to see what to do.</div>
          ) : null}
        </div>
      </Page>
    </TerminalContext.Provider>
  );
}
