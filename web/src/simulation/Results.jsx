import React from "react";
import { KPI_ROWS, compareRuns, show } from "./scenarios.js";

/** The KPIs of one run with their one-line explanations, the bottleneck, and the tables per machine and per person. */
export function RunResults({ run }) {
  const k = run.kpis;
  if (!k) return null;
  const explain = (key) => k.explain?.[key] || "";
  const machines = Object.entries(k.machines || {}).sort((a, b) => b[1].utilisation_percent - a[1].utilisation_percent);
  const people = Object.entries(k.operators || {});
  const best = Math.max(1, ...(k.throughput_by_day || [0]));
  return (
    <section className="sim-results" aria-label={`Results of ${run.name}`}>
      {k.bottleneck ? (
        <p className="sim-bottleneck" data-testid="bottleneck">
          {k.bottleneck.holds_back === false ? (
            <><b>Nothing holds the plant back.</b> The busiest station, {k.bottleneck.station} ({k.bottleneck.work_centre}), is busy only {k.bottleneck.utilisation_percent}% of its scheduled time with {k.bottleneck.queue_average} jobs waiting on average, so the orders set the pace, not the machines. </>
          ) : (
            <><b>Bottleneck: {k.bottleneck.station}</b> ({k.bottleneck.work_centre}) is busy {k.bottleneck.utilisation_percent}% of its scheduled time with {k.bottleneck.queue_average} jobs waiting on average. </>
          )}
          <span className="muted">{explain("bottleneck")}</span>
        </p>
      ) : null}
      <dl className="sim-kpis">
        {KPI_ROWS.filter((r) => r.key !== "bottleneck" && r.key !== "util").map((row) => (
          <div key={row.key} title={explain(row.explain)}>
            <dt>{row.label}</dt>
            <dd data-kpi={row.key}>{show(row, row.get(k))}</dd>
            <small>{explain(row.explain)}</small>
          </div>
        ))}
      </dl>
      <div className="sim-bars" aria-label="Units delivered each day">
        {(k.throughput_by_day || []).map((v, i) => <span key={i} title={`Day ${i + 1}: ${v} units`} style={{ height: `${Math.max(2, (v / best) * 100)}%` }} />)}
      </div>
      <details>
        <summary>Per machine</summary>
        <table className="sim-table">
          <thead><tr><th>Machine</th><th>Busy</th><th>Queue (avg / most)</th><th>Job waited</th><th>Waiting for work or material</th><th>Blocked</th><th>No operator</th><th>Broken down</th></tr></thead>
          <tbody>
            {machines.map(([code, m]) => (
              <tr key={code} className={code === k.bottleneck?.station ? "is-bottleneck" : ""}>
                <th scope="row">{code}</th><td>{m.utilisation_percent}%</td><td>{m.queue_average} / {m.queue_max}</td><td>{m.wait_hours} h</td><td>{m.starved_hours} h</td><td>{m.blocked_hours} h</td><td>{m.unmanned_hours} h</td><td>{m.down_hours} h</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted">{explain("queue")} {explain("starved_hours")} {explain("blocked_hours")}</p>
      </details>
      <details>
        <summary>Per person</summary>
        <table className="sim-table">
          <thead><tr><th>Operator</th><th>Working</th><th>Hours working</th><th>Walked</th><th>Shifts</th></tr></thead>
          <tbody>{people.map(([code, o]) => <tr key={code}><th scope="row">{code}</th><td>{o.utilisation_percent}%</td><td>{o.working_hours} h</td><td>{o.walked_metres} m</td><td>{o.shifts}</td></tr>)}</tbody>
        </table>
        <p className="muted">{explain("walking_metres_per_shift")} {explain("travel_metres_per_shift")}</p>
      </details>
    </section>
  );
}

/** Up to four runs side by side, the better value of each row marked. */
export function CompareTable({ runs }) {
  const rows = compareRuns(runs);
  const done = runs.filter((r) => r.kpis);
  if (done.length < 2) return <p className="muted">Tick two to four finished runs to compare them side by side.</p>;
  return (
    <table className="sim-table sim-compare" aria-label="Comparison of simulations">
      <thead><tr><th>KPI</th>{done.map((r) => <th key={r.id} scope="col">{r.name}</th>)}</tr></thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            <th scope="row" title={done[0].kpis.explain?.[row.explain]}>{row.label}</th>
            {row.values.map((v, i) => (
              <td key={row.runs[i]} className={row.best.includes(i) ? "is-best" : ""} data-best={row.best.includes(i) ? "true" : undefined}>
                {show(row, v)}{row.best.includes(i) ? <span className="sim-best"> ✓ best</span> : null}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
