import React, { useEffect, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { queuedEnd } from "./offline.js";
import { useTerminal } from "./TerminalContext.js";
import {
  PAUSE_KINDS,
  STATE_LABEL,
  buildEndBody,
  buildManualBody,
  formatMinutes,
  heldStep,
  judge,
  materialItems,
  pauseNeedsReason,
  runMinutes,
  stateOf,
  suggestedQuantity,
  unmeasured,
} from "./model.js";

// One operation at the terminal: what to do (instructions, material, machine), and the buttons for where it stands. The server checks every
// action again; this panel only offers what makes sense and says plainly what went wrong.

const EMPTY_END = { accepted: "", rejected: "", reject_reason: "", serials: "", generate: false, lots: "", complete: false, short_reason: "", password: "", notes: "" };

function Errors({ list }) {
  if (!list?.length) return null;
  return (
    <ul className="sf-errors" role="alert">
      {list.map((e) => (
        <li key={e}>{e}</li>
      ))}
    </ul>
  );
}

// Quantities and identities: shared by End and by manual entry.
function EndFields({ form, set, item }) {
  const produces = item.produces;
  const accepted = Number(form.accepted) || 0;
  return (
    <>
      <div className="row">
        <label className="field">
          <span>Accepted</span>
          <input inputMode="decimal" value={form.accepted} onChange={(e) => set({ accepted: e.target.value })} />
        </label>
        <label className="field">
          <span>Rejected</span>
          <input inputMode="decimal" value={form.rejected} onChange={(e) => set({ rejected: e.target.value })} />
        </label>
        {Number(form.rejected) > 0 ? (
          <label className="field grow">
            <span>Why were they rejected?</span>
            <input value={form.reject_reason} onChange={(e) => set({ reject_reason: e.target.value })} />
          </label>
        ) : null}
      </div>
      {produces?.mode === "SERIAL" && accepted > 0 ? (
        <div className="sf-identity">
          {produces.can_generate_serials ? (
            <label className="sf-check">
              <input type="checkbox" checked={form.generate} onChange={(e) => set({ generate: e.target.checked })} /> Generate the serial numbers
            </label>
          ) : null}
          {!form.generate ? (
            <label className="field">
              <span>Serial numbers of the {accepted} accepted (scan or type, one per line)</span>
              <textarea rows={3} value={form.serials} onChange={(e) => set({ serials: e.target.value })} />
            </label>
          ) : null}
        </div>
      ) : null}
      {produces?.mode === "LOT" && accepted > 0 ? (
        <label className="field">
          <span>Lots, if you split them (like PAL-1=40, one per line). Leave empty for one lot for the work order.</span>
          <textarea rows={2} value={form.lots} onChange={(e) => set({ lots: e.target.value })} />
        </label>
      ) : null}
    </>
  );
}

function Material({ item, execution, run, terminal }) {
  const items = materialItems(item);
  const [form, setForm] = useState({ item: items[0] || "", kind: "lot", number: "", quantity: "" });
  const [done, setDone] = useState([]);
  const suggested = suggestedQuantity(item, form.item);
  const record = () =>
    run(
      async () => {
        const body = { item: form.item, ...(form.kind === "lot" ? { lot_number: form.number, quantity: Number(form.quantity) } : { serial_number: form.number }) };
        const res = await terminal.consume(execution.id, body);
        const text = res.queued ? `${form.item} ${form.kind === "lot" ? `lot ${form.number} × ${form.quantity}` : `serial ${form.number}`} (saved on this device)` : `${res.item_number} ${res.lot_number ? `lot ${res.lot_number} × ${res.quantity}` : `serial ${res.serial_number}`}`;
        setDone((d) => [...d, text]);
        setForm((f) => ({ ...f, number: "", quantity: "" }));
        return res;
      },
      "Material recorded."
    );
  return (
    <section className="sf-section" aria-label="Record material used">
      <h4>Material used</h4>
      <div className="row">
        <label className="field">
          <span>Item</span>
          <input list="sf-items" value={form.item} onChange={(e) => setForm({ ...form, item: e.target.value })} />
          <datalist id="sf-items">
            {items.map((i) => (
              <option key={i} value={i} />
            ))}
          </datalist>
        </label>
        <label className="field">
          <span>Identified by</span>
          <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
            <option value="lot">Lot</option>
            <option value="serial">Serial number</option>
          </select>
        </label>
        <label className="field">
          <span>{form.kind === "lot" ? "Lot number" : "Serial number"}</span>
          <input value={form.number} onChange={(e) => setForm({ ...form, number: e.target.value })} />
        </label>
        {form.kind === "lot" ? (
          <label className="field">
            <span>Quantity</span>
            <input inputMode="decimal" value={form.quantity} placeholder={suggested ? String(suggested) : ""} onChange={(e) => setForm({ ...form, quantity: e.target.value })} />
          </label>
        ) : null}
        {form.kind === "lot" && suggested ? (
          <button type="button" className="btn ghost" aria-label={`Use the suggested quantity ${suggested}`} onClick={() => setForm({ ...form, quantity: String(suggested) })}>
            Suggested from the BOM: {suggested}
          </button>
        ) : null}
        <button type="button" className="btn secondary" disabled={!form.item || !form.number} onClick={record}>
          Record material
        </button>
      </div>
      {done.length ? <p className="muted">Recorded: {done.join("; ")}</p> : null}
    </section>
  );
}

function Measurements({ item, execution, run, terminal }) {
  const [values, setValues] = useState({});
  const [last, setLast] = useState({});
  const record = (c) =>
    run(
      async () => {
        const res = await terminal.measure(execution.id, { characteristic: c.ref, actual: Number(values[c.ref]) });
        setLast((l) => ({ ...l, [c.ref]: res.queued ? { conforming: judge(c, values[c.ref]) === "ok", queued: true } : res }));
        setValues((v) => ({ ...v, [c.ref]: "" }));
        return res;
      },
      "Measurement recorded."
    );
  return (
    <section className="sf-section" aria-label="Measurements">
      <h4>Measurements</h4>
      <table>
        <thead>
          <tr>
            <th>Dimension</th>
            <th>Limits</th>
            <th>Measured</th>
            <th>Reading</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {item.characteristics.map((c) => {
            const verdict = judge(c, values[c.ref]);
            const result = last[c.ref];
            return (
              <tr key={c.ref}>
                <td>
                  <strong>{c.ref}</strong> {c.description} {c.mandatory ? <span className="badge">required</span> : null}
                </td>
                <td>
                  {c.min} to {c.max} {c.uom}
                </td>
                <td>
                  {c.measured}
                  {result ? <span className={result.conforming ? "sf-ok" : "sf-out"}> {result.conforming ? "in tolerance" : "OUT of tolerance"}{result.queued ? " (saved on this device)" : ""}</span> : null}
                </td>
                <td>
                  <input aria-label={`Reading for ${c.ref}`} inputMode="decimal" value={values[c.ref] ?? ""} onChange={(e) => setValues({ ...values, [c.ref]: e.target.value })} />
                  {verdict ? <span className={verdict === "ok" ? "sf-ok" : "sf-out"}> {verdict === "ok" ? "OK" : "outside limits"}</span> : null}
                </td>
                <td>
                  <button type="button" className="btn secondary" disabled={verdict === null} onClick={() => record(c)} aria-label={`Record ${c.ref}`}>
                    Record
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

// The steps of the operation: a safety step carries a warning and is completed only with an explicit acknowledgement; a step done stays done.
// A step the operator cannot do is marked Not done with the reason; the steps after it wait (the server holds them too) and planning is told.
function Steps({ steps, execution, run, terminal }) {
  const [ack, setAck] = useState({});
  const [asking, setAsking] = useState(null);
  const [reason, setReason] = useState("");
  const mandatoryLeft = steps.filter((s) => s.mandatory && !s.done).length;
  const held = heldStep(steps);
  return (
    <section className="sf-section" aria-label="Steps">
      <h4>Steps</h4>
      <ol className="sf-steps">
        {steps.map((s) => {
          const waiting = held && !s.done && s.seq > held.seq;
          return (
            <li key={s.id} className={s.done ? "done" : s.not_done ? "not-done" : waiting ? "waiting" : ""}>
              <p>
                {s.safety ? <span className="badge locked" role="img" aria-label="Safety step">⚠ Safety</span> : null}{" "}
                {s.quality_check ? <span className="badge" role="img" aria-label="Quality check">✔ Quality check</span> : null}{" "}
                <strong>{s.seq}.</strong> {s.text} {s.mandatory ? null : <span className="muted">(optional)</span>}
              </p>
              {s.document ? (
                s.document.missing ? (
                  <p className="sf-out">The document for this step is missing. Tell your supervisor.</p>
                ) : (
                  <p className="muted">Document: {s.document.item_number} {s.document.name}</p>
                )
              ) : null}
              {s.done ? (
                <p className="sf-ok">Done{s.offline ? " (saved on this device)" : ""}</p>
              ) : s.not_done ? (
                <p className="sf-out" role="status">
                  Not done: {s.reason || "no reason given"}
                  {s.offline ? " (saved on this device)" : ""}. The steps after it wait.
                </p>
              ) : null}
              {execution && !s.done && !waiting ? (
                asking === s.id ? (
                  <div className="row">
                    <label className="field grow">
                      <span>Why can step {s.seq} not be done?</span>
                      <input value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
                    </label>
                    <button
                      type="button"
                      className="btn secondary"
                      disabled={!reason.trim()}
                      aria-label={`Confirm step ${s.seq} not done`}
                      onClick={() =>
                        run(async () => {
                          const res = await terminal.stepNotDone(execution.id, { step: s.id, seq: s.seq, reason: reason.trim() });
                          setAsking(null);
                          setReason("");
                          return res;
                        }, `Step ${s.seq} marked not done; planning has been told.`)
                      }
                    >
                      Mark not done
                    </button>
                    <button type="button" className="btn ghost" onClick={() => setAsking(null)}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <div className="row">
                    {s.safety ? (
                      <label className="field">
                        <span>I have read and understood the warning in step {s.seq}</span>
                        <input type="checkbox" checked={Boolean(ack[s.id])} onChange={(e) => setAck({ ...ack, [s.id]: e.target.checked })} />
                      </label>
                    ) : null}
                    <button
                      type="button"
                      className="btn secondary"
                      disabled={s.safety && !ack[s.id]}
                      aria-label={`Mark step ${s.seq} done`}
                      onClick={() => run(() => terminal.step(execution.id, { step: s.id, seq: s.seq, ...(s.safety ? { acknowledged: true } : {}) }), `Step ${s.seq} done.`)}
                    >
                      Done
                    </button>
                    {!s.not_done ? (
                      <button type="button" className="btn ghost" aria-label={`Step ${s.seq} not done`} onClick={() => { setAsking(s.id); setReason(""); }}>
                        Not done
                      </button>
                    ) : null}
                  </div>
                )
              ) : null}
              {waiting ? <p className="muted">Waiting for step {held.seq}.</p> : null}
            </li>
          );
        })}
      </ol>
      {execution && mandatoryLeft ? <p className="muted">{mandatoryLeft} required step{mandatoryLeft === 1 ? "" : "s"} still to do before this operation can end.</p> : null}
    </section>
  );
}

function Running({ item, onChanged, onEnded }) {
  const execution = item.open_execution;
  const terminal = useTerminal();
  const feedback = useFeedback();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [pause, setPause] = useState({ kind: "BREAK", reason: "" });
  const [form, setForm] = useState(EMPTY_END);
  const [problems, setProblems] = useState([]);
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30000);
    return () => clearInterval(t);
  }, []);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  const run = async (fn, success) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fn();
      // An action kept on the device is not done yet: say so rather than that it worked.
      if (res?.queued) feedback.info("Saved on this device. It will be sent when the network is back.");
      else if (success) feedback.success(success);
      await onChanged();
      return res;
    } catch (e) {
      setError(e);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const end = async () => {
    const built = buildEndBody(form, item);
    setProblems(built.errors || []);
    if (built.errors) return;
    const res = await run(() => terminal.end(execution.id, built.body));
    if (res) onEnded(res.queued ? queuedEnd(item, built.body) : { ...res, item });
  };

  const paused = stateOf(item) === "paused";
  return (
    <div className="sf-running">
      <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
      <p className="sf-clock" aria-live="polite">
        {paused ? "Paused" : "Running"} · run time <strong>{formatMinutes(runMinutes(execution, now))}</strong>
        {execution.paused_minutes > 0 ? ` · paused ${formatMinutes(execution.paused_minutes)}` : ""}
        {execution.machine_counts ? ` · machine counted ${execution.machine_counts.good} good, ${execution.machine_counts.bad} bad` : ""}
      </p>
      {paused ? (
        <div className="sf-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => run(() => terminal.resume(execution.id), "Resumed.")}>
            Resume
          </button>
        </div>
      ) : (
        <div className="row">
          <label className="field">
            <span>Pause for</span>
            <select value={pause.kind} onChange={(e) => setPause({ ...pause, kind: e.target.value })}>
              {PAUSE_KINDS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {pauseNeedsReason(pause.kind) ? (
            <label className="field grow">
              <span>Reason</span>
              <input value={pause.reason} onChange={(e) => setPause({ ...pause, reason: e.target.value })} />
            </label>
          ) : null}
          <button type="button" className="btn secondary" disabled={busy || (pauseNeedsReason(pause.kind) && pause.reason.trim().length < 3)} onClick={() => run(() => terminal.pause(execution.id, pause), "Paused.")}>
            Pause
          </button>
        </div>
      )}
      {!paused ? (
        <>
          <Material item={item} execution={execution} run={run} terminal={terminal} />
          {item.instructions?.steps?.length ? <Steps steps={item.instructions.steps} execution={execution} run={run} terminal={terminal} /> : null}
          {item.characteristics.length ? <Measurements item={item} execution={execution} run={run} terminal={terminal} /> : null}
          <section className="sf-section" aria-label="End the operation">
            <h4>End</h4>
            <EndFields form={form} set={set} item={item} />
            <label className="sf-check">
              <input type="checkbox" checked={form.complete} onChange={(e) => set({ complete: e.target.checked })} /> This completes the operation
            </label>
            {form.complete && Number(item.balance?.available || 0) - (Number(form.accepted) || 0) - (Number(form.rejected) || 0) > 0 ? (
              <label className="field">
                <span>Why is it closed short?</span>
                <input value={form.short_reason} onChange={(e) => set({ short_reason: e.target.value })} />
              </label>
            ) : null}
            {item.activity_kind?.requires_buyoff ? (
              <label className="field">
                <span>Your password (this work is signed off at the end)</span>
                <input type="password" autoComplete="current-password" value={form.password} onChange={(e) => set({ password: e.target.value })} />
              </label>
            ) : null}
            <label className="field">
              <span>Notes</span>
              <input value={form.notes} onChange={(e) => set({ notes: e.target.value })} />
            </label>
            {unmeasured(item).length ? <p className="muted">Still to measure: {unmeasured(item).join(", ")}</p> : null}
            <Errors list={problems} />
            <div className="sf-actions">
              <button type="button" className="btn" disabled={busy} onClick={end}>
                End operation
              </button>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}

function ManualEntry({ item, onChanged, onEnded }) {
  const feedback = useFeedback();
  const [form, setForm] = useState({ ...EMPTY_END, started_at: "", ended_at: "", entry_reason: "" });
  const [problems, setProblems] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const submit = async () => {
    const built = buildManualBody(form, item);
    setProblems(built.errors || []);
    if (built.errors) return;
    setBusy(true);
    setError(null);
    try {
      const res = await mes.record(item.work_order, item.operation, built.body);
      feedback.success("Times recorded.");
      onEnded({ ...res, item });
      await onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="sf-section" aria-label="Enter times by hand">
      <h4>Enter the times by hand</h4>
      <p className="muted">For work that was done but not recorded as it happened. It is marked as entered by hand, with your reason.</p>
      <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
      <div className="row">
        <label className="field">
          <span>Started</span>
          <input type="datetime-local" value={form.started_at} onChange={(e) => set({ started_at: e.target.value })} />
        </label>
        <label className="field">
          <span>Ended</span>
          <input type="datetime-local" value={form.ended_at} onChange={(e) => set({ ended_at: e.target.value })} />
        </label>
      </div>
      <EndFields form={form} set={set} item={item} />
      {item.activity_kind?.requires_buyoff ? (
        <label className="field">
          <span>Your password (this work is signed off)</span>
          <input type="password" autoComplete="current-password" value={form.password} onChange={(e) => set({ password: e.target.value })} />
        </label>
      ) : null}
      <label className="field">
        <span>Why were the times not recorded as they happened?</span>
        <input value={form.entry_reason} onChange={(e) => set({ entry_reason: e.target.value })} />
      </label>
      <Errors list={problems} />
      <div className="sf-actions">
        <button type="button" className="btn" disabled={busy} onClick={submit}>
          Save the times
        </button>
      </div>
    </section>
  );
}

export default function OperationPanel({ item, onChanged, onEnded }) {
  const terminal = useTerminal();
  const feedback = useFeedback();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [override, setOverride] = useState("");
  const [manual, setManual] = useState(false);
  const state = stateOf(item);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await terminal.start(item.work_order, item.operation, override.trim() ? { override_reason: override.trim() } : {});
      if (res?.queued) feedback.info("Saved on this device. It will be sent when the network is back.");
      else feedback.success("Started.");
      await onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="panel sf-panel" aria-label={`${item.work_order} ${item.operation}`}>
      <div className="panel-head">
        <h3>
          {item.work_order} · {item.operation} {item.operation_name}
        </h3>
        <span className={`badge ${state === "blocked" ? "locked" : state === "ready" ? "active" : "pending"}`}>{STATE_LABEL[state]}</span>
      </div>
      <p className="muted">
        {item.quantity} {item.uom} · planned {item.planned_duration}
        {item.work_centre ? ` · ${item.work_centre.name}` : ""}
        {item.activity_kind ? ` · ${item.activity_kind.name}` : ""}
        {item.balance ? ` · ${item.balance.available} left to do` : ""}
      </p>
      <div className="sf-grid2">
        <section className="sf-section" aria-label="Work instructions">
          <h4>Work instructions</h4>
          {state !== "running" && state !== "paused" && item.instructions?.steps?.length ? <Steps steps={item.instructions.steps} execution={null} run={() => {}} terminal={terminal} /> : null}
          {item.instructions?.text || item.instructions?.description ? <p className="sf-instructions">{item.instructions.text || item.instructions.description}</p> : <p className="muted">No instructions for this operation.</p>}
        </section>
        <section className="sf-section" aria-label="Material and machine">
          <h4>Raw material</h4>
          {item.raw_material.length ? (
            <ul className="sf-plain">
              {item.raw_material.map((m) => (
                <li key={`${m.find_number}-${m.item}`}>
                  {m.item}: {m.required} {m.uom}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">None assigned.</p>
          )}
          <h4>Machine and tools</h4>
          {item.machines_and_tools.length ? (
            <ul className="sf-plain">
              {item.machines_and_tools.map((m) => (
                <li key={m.code}>
                  {m.name || m.code} <span className="muted">({m.type.toLowerCase()})</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">None booked.</p>
          )}
        </section>
      </div>
      {state === "running" || state === "paused" ? (
        <Running item={item} onChanged={onChanged} onEnded={onEnded} />
      ) : (
        <div className="sf-start">
          <ErrorNotice error={error} ctx={{ method: "POST" }} onDismiss={() => setError(null)} />
          {item.blockers?.length ? (
            <div className="sf-blockers" role="status">
              <strong>Not ready:</strong>
              <ul>
                {item.blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
              <label className="field">
                <span>A supervisor can start it anyway, with a reason</span>
                <input value={override} onChange={(e) => setOverride(e.target.value)} />
              </label>
            </div>
          ) : null}
          <div className="sf-actions">
            <button type="button" className="btn" disabled={busy || (!item.ready && override.trim().length < 3)} onClick={start}>
              Start
            </button>
            <button type="button" className="btn ghost" onClick={() => setManual((m) => !m)}>
              {manual ? "Hide" : "Enter times by hand"}
            </button>
          </div>
          {manual ? <ManualEntry item={item} onChanged={onChanged} onEnded={onEnded} /> : null}
        </div>
      )}
    </article>
  );
}
