import React, { useEffect, useState } from "react";
import { mes } from "../api.js";
import { DataState } from "../components/states/States.jsx";
import { DOWNTIME_LABEL, GROUPS, PRESETS, analyticsQuery, minutesText, oeeBand, percent, shares, weakestPart } from "../analytics/model.js";

// Production analytics: yield, downtime and OEE of the executions that ended in a period, from what operators recorded. The server works out every
// figure (and applies the department rules); this page chooses the period and the grouping and shows the answer in words as well as bars.

const PART_LABEL = { availability: "Availability", performance: "Performance", quality: "Quality" };

function Tile({ label, value, note }) {
  return (
    <div className="an-tile">
      <span className="an-tile-label">{label}</span>
      <strong className="an-tile-value">{value}</strong>
      {note ? <span className="an-tile-note">{note}</span> : null}
    </div>
  );
}

function Bars({ title, rows, label, value, unit }) {
  if (!rows.length) return null;
  return (
    <section className="an-bars" aria-label={title}>
      <h4>{title}</h4>
      <ul>
        {shares(rows, value).map((r) => (
          <li key={r[label]}>
            <span className="an-bar-label">{DOWNTIME_LABEL[r[label]] || r[label]}</span>
            <span className="an-bar" aria-hidden="true">
              <i style={{ width: `${Math.round(r.share * 100)}%` }} />
            </span>
            <span className="an-bar-value">{unit(r)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function AnalyticsPage() {
  const [choice, setChoice] = useState({ days: 30, from: "", to: "", group: "day", work_order: "", operation: "", machine: "" });
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const query = analyticsQuery(choice, new Date(Math.floor(Date.now() / 60000) * 60000)); // minute steps, so typing does not re-ask for nothing
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: "loading" }));
    mes
      .analytics(query)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState({ status: "error", data: null, error }));
    return () => {
      live = false;
    };
  }, [query]);
  const set = (patch) => setChoice((c) => ({ ...c, ...patch }));
  const data = state.data;
  const totals = data?.totals;
  const weakest = totals ? weakestPart(totals) : null;
  const filtered = Boolean(choice.from || choice.to || choice.work_order.trim() || choice.operation.trim() || choice.machine.trim());
  const hasData = Boolean(totals && totals.executions > 0);
  return (
    <div className="an-page">
      <div className="page-head">
        <div>
          <h2>Analytics</h2>
          <p className="muted">Yield, downtime and OEE of the operations that ended in the period, from what operators recorded.</p>
        </div>
      </div>
      <div className="row an-filters">
        <label className="field">
          <span>Period</span>
          <select value={choice.days} onChange={(e) => set({ days: Number(e.target.value), from: "", to: "" })} disabled={Boolean(choice.from || choice.to)}>
            {PRESETS.map(([days, label]) => (
              <option key={days} value={days}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>From</span>
          <input type="date" value={choice.from} onChange={(e) => set({ from: e.target.value })} />
        </label>
        <label className="field">
          <span>To</span>
          <input type="date" value={choice.to} onChange={(e) => set({ to: e.target.value })} />
        </label>
        <label className="field">
          <span>Group by</span>
          <select value={choice.group} onChange={(e) => set({ group: e.target.value })}>
            {GROUPS.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Work order</span>
          <input value={choice.work_order} onChange={(e) => set({ work_order: e.target.value })} />
        </label>
        <label className="field">
          <span>Operation</span>
          <input value={choice.operation} onChange={(e) => set({ operation: e.target.value })} />
        </label>
        <label className="field">
          <span>Machine</span>
          <input value={choice.machine} onChange={(e) => set({ machine: e.target.value })} />
        </label>
      </div>
      <DataState
        loading={state.status === "loading"}
        error={state.error}
        hasData={hasData}
        isFiltered={filtered}
        noun="analytics"
        emptyTitle="Nothing ended in this period"
        emptyMessage="Pick a longer period or clear the filters."
        onClearFilters={() => setChoice({ days: 30, from: "", to: "", group: choice.group, work_order: "", operation: "", machine: "" })}
      >
        {hasData ? (
          <>
            {data.truncated ? (
              <p className="an-note" role="status">
                More than 20,000 executions ended in this period; only the first 20,000 are counted. Choose a shorter period.
              </p>
            ) : null}
            <div className="an-tiles" aria-label="Totals">
              <Tile label="OEE" value={percent(totals.oee)} note={oeeBand(totals.oee)} />
              <Tile label="Yield" value={percent(totals.yield)} note={`${totals.accepted} accepted, ${totals.rejected} rejected`} />
              <Tile label="Availability" value={percent(totals.availability)} note={`${minutesText(totals.run_minutes)} running`} />
              <Tile label="Performance" value={percent(totals.performance)} note={`${minutesText(totals.ideal_minutes)} ideal`} />
              <Tile label="Downtime" value={minutesText(totals.downtime_minutes)} note={`${totals.executions} executions`} />
            </div>
            {weakest ? (
              <p className="an-note">
                Biggest loss: <strong>{PART_LABEL[weakest].toLowerCase()}</strong> ({percent(totals[weakest])}).
              </p>
            ) : null}
            <table aria-label="By group">
              <thead>
                <tr>
                  <th>{GROUPS.find(([k]) => k === data.group_by)?.[1]}</th>
                  <th>Executions</th>
                  <th>Accepted</th>
                  <th>Rejected</th>
                  <th>Yield</th>
                  <th>Run</th>
                  <th>Downtime</th>
                  <th>Availability</th>
                  <th>Performance</th>
                  <th>OEE</th>
                </tr>
              </thead>
              <tbody>
                {data.groups.map((g) => (
                  <tr key={g.key}>
                    <td>{g.key}</td>
                    <td>{g.executions}</td>
                    <td>{g.accepted}</td>
                    <td>{g.rejected}</td>
                    <td>{percent(g.yield)}</td>
                    <td>{minutesText(g.run_minutes)}</td>
                    <td>{minutesText(g.downtime_minutes)}</td>
                    <td>{percent(g.availability)}</td>
                    <td>{percent(g.performance)}</td>
                    <td>
                      {percent(g.oee)} <span className="muted">({oeeBand(g.oee)})</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="an-pair">
              <Bars title="Downtime by reason" rows={data.downtime} label="kind" value="minutes" unit={(r) => `${minutesText(r.minutes)} (${r.count})`} />
              <Bars title="Scrap by reason" rows={data.scrap} label="reason" value="quantity" unit={(r) => `${r.quantity} (${r.count})`} />
            </div>
            {data.group_by === "day" ? <Bars title="OEE by day" rows={data.groups.map((g) => ({ ...g, oeePct: Math.round((g.oee || 0) * 1000) / 10 }))} label="key" value="oeePct" unit={(r) => percent(r.oee)} /> : null}
          </>
        ) : null}
      </DataState>
    </div>
  );
}
