import React, { useCallback, useEffect, useMemo, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import { nodeOptions } from "../plans/model.js";
import { WEEKDAYS, buildClosedBody, buildKindBody, buildLocationBody, buildShiftBody, daysText, kindRules, shiftHours } from "../setup/model.js";

// Setup: the things the rest of MES is configured by: shift calendars and closed dates for each factory node (they decide when an operator or machine is
// available), the activity kinds that give an operation its rules, and the stock locations material is held in. The server holds every rule.

function useAsync(loader, key) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: "loading" }));
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  return { ...state, reload: useCallback(() => setNonce((n) => n + 1), []) };
}

function useWrite(onDone) {
  const feedback = useFeedback();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn, message) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fn();
      feedback.success(message);
      await onDone?.(res);
      return res;
    } catch (e) {
      setError(e);
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { run, error, busy, clear: () => setError(null) };
}

const Errors = ({ list }) =>
  list?.length ? (
    <ul className="sf-errors" role="alert">
      {list.map((e) => (
        <li key={e}>{e}</li>
      ))}
    </ul>
  ) : null;

const Field = ({ label, children, grow }) => (
  <label className={`field ${grow ? "grow" : ""}`}>
    <span>{label}</span>
    {children}
  </label>
);

// ── Calendars ────────────────────────────────────────────────────────────────

function Calendars() {
  const tree = useAsync(() => mes.factoryTree(), 0);
  const nodes = useMemo(() => nodeOptions(tree.data?.items), [tree.data]);
  const [nodeId, setNodeId] = useState("");
  const shifts = useAsync(() => (nodeId ? mes.shifts(nodeId) : null), `s${nodeId}`);
  const closed = useAsync(() => (nodeId ? mes.closedDates(nodeId) : null), `c${nodeId}`);
  const reload = async () => {
    shifts.reload();
    closed.reload();
  };
  const w = useWrite(reload);
  const blank = { code: "", name: "", weekdays: [1, 2, 3, 4, 5], start_time: "06:00", end_time: "14:00", break_minutes: "30" };
  const [shift, setShift] = useState(blank);
  const [day, setDay] = useState({ date: "", reason: "" });
  const [problems, setProblems] = useState([]);
  const items = shifts.data?.items || [];
  const dates = closed.data?.items || [];
  return (
    <div>
      <Field label="Factory node">
        <select value={nodeId} onChange={(e) => setNodeId(e.target.value)}>
          <option value="">Choose a node…</option>
          {nodes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.label.trim()}
            </option>
          ))}
        </select>
      </Field>
      {!nodeId ? <p className="muted">Choose a node to see and change its shifts and closed dates. A node without shifts is available round the clock.</p> : null}
      {nodeId ? (
        <>
          <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
          <Errors list={problems} />
          <h4>Shifts</h4>
          <DataState loading={shifts.status === "loading"} error={shifts.error} hasData={items.length > 0} noun="shifts" emptyTitle="No shifts at this node" emptyMessage="It is treated as available round the clock until a shift is added.">
            <table aria-label="Shifts">
              <thead>
                <tr><th>Shift</th><th>Days</th><th>Hours</th><th>Break</th><th>Status</th><th /></tr>
              </thead>
              <tbody>
                {items.map((s) => (
                  <tr key={s.id}>
                    <td>{s.code} {s.name}</td>
                    <td>{daysText(s.weekdays)}</td>
                    <td>{s.start_time}–{s.end_time} ({shiftHours(s)} h)</td>
                    <td>{s.break_minutes} min</td>
                    <td>{s.status === "ACTIVE" ? "Active" : "Inactive"}</td>
                    <td>
                      <button type="button" className="link" disabled={w.busy} aria-label={`${s.status === "ACTIVE" ? "Deactivate" : "Activate"} ${s.code}`} onClick={() => w.run(() => mes.updateShift(nodeId, s.id, { status: s.status === "ACTIVE" ? "INACTIVE" : "ACTIVE" }), "Shift updated.")}>
                        {s.status === "ACTIVE" ? "deactivate" : "activate"}
                      </button>{" "}
                      <button type="button" className="link" disabled={w.busy} aria-label={`Delete ${s.code}`} onClick={() => w.run(() => mes.deleteShift(nodeId, s.id), "Shift deleted.")}>
                        delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </DataState>
          <section className="sk-form" aria-label="Add a shift">
            <h4>Add a shift</h4>
            <div className="row">
              <Field label="Code">
                <input value={shift.code} onChange={(e) => setShift({ ...shift, code: e.target.value })} />
              </Field>
              <Field label="Name">
                <input value={shift.name} onChange={(e) => setShift({ ...shift, name: e.target.value })} />
              </Field>
              <Field label="Starts">
                <input type="time" value={shift.start_time} onChange={(e) => setShift({ ...shift, start_time: e.target.value })} />
              </Field>
              <Field label="Ends">
                <input type="time" value={shift.end_time} onChange={(e) => setShift({ ...shift, end_time: e.target.value })} />
              </Field>
              <Field label="Break (minutes)">
                <input inputMode="numeric" value={shift.break_minutes} onChange={(e) => setShift({ ...shift, break_minutes: e.target.value })} />
              </Field>
            </div>
            <fieldset className="sv-part">
              <legend>Days it runs</legend>
              {WEEKDAYS.map(([n, label]) => (
                <label key={n} className="field">
                  <span>{label}</span>
                  <input type="checkbox" checked={shift.weekdays.includes(n)} onChange={(e) => setShift({ ...shift, weekdays: e.target.checked ? [...shift.weekdays, n] : shift.weekdays.filter((d) => d !== n) })} />
                </label>
              ))}
            </fieldset>
            <button
              type="button"
              className="btn secondary"
              disabled={w.busy}
              onClick={async () => {
                const built = buildShiftBody(shift);
                setProblems(built.errors || []);
                if (built.errors) return;
                if (await w.run(() => mes.addShift(nodeId, built.body), "Shift added.")) setShift({ ...blank });
              }}
            >
              Add shift
            </button>
          </section>
          <h4>Closed dates</h4>
          <ul aria-label="Closed dates">
            {dates.map((d) => (
              <li key={d.date}>
                {d.date} {d.reason ? <span className="muted">{d.reason}</span> : null}{" "}
                <button type="button" className="link" disabled={w.busy} aria-label={`Reopen ${d.date}`} onClick={() => w.run(() => mes.removeClosedDate(nodeId, d.date), "Date reopened.")}>
                  reopen
                </button>
              </li>
            ))}
            {!dates.length ? <li className="muted">None.</li> : null}
          </ul>
          <div className="row" role="group" aria-label="Close a date">
            <Field label="Date">
              <input type="date" value={day.date} onChange={(e) => setDay({ ...day, date: e.target.value })} />
            </Field>
            <Field label="Reason" grow>
              <input value={day.reason} onChange={(e) => setDay({ ...day, reason: e.target.value })} />
            </Field>
            <button
              type="button"
              className="btn secondary"
              disabled={w.busy}
              onClick={async () => {
                const built = buildClosedBody(day);
                setProblems(built.errors || []);
                if (built.errors) return;
                if (await w.run(() => mes.addClosedDate(nodeId, built.body), "Date closed.")) setDay({ date: "", reason: "" });
              }}
            >
              Close date
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

// ── Activity kinds ───────────────────────────────────────────────────────────

function Kinds() {
  const list = useAsync(() => mes.activityKinds(), 0);
  const w = useWrite(list.reload);
  const [form, setForm] = useState({ code: "", name: "", description: "", requires_measurements: false, requires_buyoff: false });
  const [problems, setProblems] = useState([]);
  const items = list.data?.items || [];
  return (
    <div>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <DataState loading={list.status === "loading"} error={list.error} hasData={items.length > 0} noun="activity kinds" emptyTitle="No activity kinds" emptyMessage="A kind gives an operation its rules: that its dimensions must be measured, that it is signed off.">
        <table aria-label="Activity kinds">
          <thead>
            <tr><th>Kind</th><th>Rules</th><th>Status</th><th /></tr>
          </thead>
          <tbody>
            {items.map((k) => (
              <tr key={k.id}>
                <td>{k.code} {k.name}</td>
                <td>{kindRules(k)}</td>
                <td>{k.status === "ACTIVE" ? "Active" : "Inactive"}</td>
                <td>
                  <button type="button" className="link" disabled={w.busy} aria-label={`${k.status === "ACTIVE" ? "Deactivate" : "Activate"} ${k.code}`} onClick={() => w.run(() => mes.updateActivityKind(k.id, { status: k.status === "ACTIVE" ? "INACTIVE" : "ACTIVE" }), "Kind updated.")}>
                    {k.status === "ACTIVE" ? "deactivate" : "activate"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataState>
      <section className="sk-form" aria-label="Add an activity kind">
        <h4>Add an activity kind</h4>
        <Errors list={problems} />
        <div className="row">
          <Field label="Code">
            <input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
          </Field>
          <Field label="Name">
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Description" grow>
            <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </Field>
          <label className="field">
            <span>Dimensions must be measured</span>
            <input type="checkbox" checked={form.requires_measurements} onChange={(e) => setForm({ ...form, requires_measurements: e.target.checked })} />
          </label>
          <label className="field">
            <span>Signed off at the end</span>
            <input type="checkbox" checked={form.requires_buyoff} onChange={(e) => setForm({ ...form, requires_buyoff: e.target.checked })} />
          </label>
          <button
            type="button"
            className="btn secondary"
            disabled={w.busy}
            onClick={async () => {
              const built = buildKindBody(form);
              setProblems(built.errors || []);
              if (built.errors) return;
              if (await w.run(() => mes.createActivityKind(built.body), "Activity kind added.")) setForm({ code: "", name: "", description: "", requires_measurements: false, requires_buyoff: false });
            }}
          >
            Add kind
          </button>
        </div>
      </section>
    </div>
  );
}

// ── Stock locations ──────────────────────────────────────────────────────────

function Locations() {
  const list = useAsync(() => mes.locations(), 0);
  const tree = useAsync(() => mes.factoryTree().catch(() => ({ items: [] })), 0);
  const nodes = useMemo(() => nodeOptions(tree.data?.items), [tree.data]);
  const w = useWrite(list.reload);
  const [form, setForm] = useState({ code: "", name: "", node_id: "" });
  const [problems, setProblems] = useState([]);
  const items = list.data?.items || [];
  return (
    <div>
      <ErrorNotice error={w.error} ctx={{ method: "POST" }} onDismiss={w.clear} />
      <DataState loading={list.status === "loading"} error={list.error} hasData={items.length > 0} noun="stock locations" emptyTitle="No stock locations" emptyMessage="Add the places material is held, such as a store or a line-side rack.">
        <table aria-label="Stock locations">
          <thead>
            <tr><th>Code</th><th>Name</th><th>Status</th></tr>
          </thead>
          <tbody>
            {items.map((l) => (
              <tr key={l.id}>
                <td>{l.code}</td>
                <td>{l.name}</td>
                <td>{l.status === "INACTIVE" ? "Inactive" : "Active"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataState>
      <section className="sk-form" aria-label="Add a stock location">
        <h4>Add a stock location</h4>
        <Errors list={problems} />
        <div className="row">
          <Field label="Code">
            <input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
          </Field>
          <Field label="Name" grow>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Where in the factory (optional)">
            <select value={form.node_id} onChange={(e) => setForm({ ...form, node_id: e.target.value })}>
              <option value="">Not tied to a node</option>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.label.trim()}
                </option>
              ))}
            </select>
          </Field>
          <button
            type="button"
            className="btn secondary"
            disabled={w.busy}
            onClick={async () => {
              const built = buildLocationBody(form);
              setProblems(built.errors || []);
              if (built.errors) return;
              if (await w.run(() => mes.createLocation(built.body), "Location added.")) setForm({ code: "", name: "", node_id: "" });
            }}
          >
            Add location
          </button>
        </div>
      </section>
    </div>
  );
}

export default function SetupPage() {
  const [tab, setTab] = useState("calendars");
  return (
    <div className="su-page">
      <div className="page-head">
        <div>
          <h2>Setup</h2>
          <p className="muted">Shift calendars, activity kinds and stock locations: what the rest of the shop floor is configured by.</p>
        </div>
      </div>
      <div className="pb-tabs" role="tablist" aria-label="Views">
        {[["calendars", "Calendars"], ["kinds", "Activity kinds"], ["locations", "Stock locations"]].map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={`btn ${tab === key ? "" : "ghost"}`} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>
      {tab === "calendars" ? <Calendars /> : null}
      {tab === "kinds" ? <Kinds /> : null}
      {tab === "locations" ? <Locations /> : null}
    </div>
  );
}
