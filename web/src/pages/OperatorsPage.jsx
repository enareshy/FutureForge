import React, { useEffect, useState } from "react";
import { mes } from "../api.js";
import { DataState } from "../components/states/States.jsx";

// Operators: per operator, availability, utilization over the period, the machines they are qualified on, what they are doing now, and setup, run and idle
// time. Everything is worked out by the server from the executions and pauses; an operator with no activity shows 0%, not an error.

const PERIODS = [[7, "Last 7 days"], [14, "Last 14 days"], [30, "Last 30 days"]];
const AVAILABILITY = { AVAILABLE: "Available", WORKING: "Working", MAINTENANCE: "In maintenance", OUT_OF_SERVICE: "Out of service", ACTIVE: "Available" };

export const periodQuery = (days, now = new Date()) =>
  `?from=${encodeURIComponent(new Date(now.getTime() - Number(days) * 86_400_000).toISOString())}&to=${encodeURIComponent(now.toISOString())}`;

const percent = (p) => (p == null ? "–" : `${p}%`);

export default function OperatorsPage() {
  const [days, setDays] = useState(7);
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const query = periodQuery(days, new Date(Math.floor(Date.now() / 60000) * 60000));
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: "loading" }));
    mes
      .operatorUtilization(query)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
  }, [query]);
  const operators = state.data?.operators || [];
  return (
    <div className="op-page">
      <div className="page-head">
        <div>
          <h2>Operators</h2>
          <p className="muted">Availability, utilization and what each operator is doing, from the executions they have recorded.</p>
        </div>
      </div>
      <div className="row">
        <label className="field">
          <span>Period</span>
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {PERIODS.map(([d, label]) => (
              <option key={d} value={d}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <DataState loading={state.status === "loading"} error={state.error} hasData={operators.length > 0} noun="operators" emptyTitle="No operators" emptyMessage="Add operator resources linked to users in the Factory page.">
        <table aria-label="Operators">
          <thead>
            <tr>
              <th>Operator</th>
              <th>Availability</th>
              <th>Utilization</th>
              <th>Qualified machines</th>
              <th>Now</th>
              <th>Setup</th>
              <th>Run</th>
              <th>Idle</th>
            </tr>
          </thead>
          <tbody>
            {operators.map((o) => (
              <tr key={o.operator.resource}>
                <td>
                  {o.operator.name || o.operator.resource} <span className="muted">{o.operator.resource}</span>
                </td>
                <td>{AVAILABILITY[o.availability] || o.availability}</td>
                <td>{percent(o.utilization_percent)}</td>
                <td>{o.qualified_machines?.length ? o.qualified_machines.join(", ") : <span className="muted">none listed</span>}</td>
                <td>{o.current ? `${o.current.work_order} ${o.current.operation}` : <span className="muted">idle</span>}</td>
                <td>{o.setup}</td>
                <td>{o.run}</td>
                <td>{o.idle ?? "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {state.data?.note ? <p className="muted">{state.data.note}</p> : null}
      </DataState>
    </div>
  );
}
