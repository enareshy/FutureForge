import React, { useCallback, useEffect, useMemo, useState } from "react";
import { mes } from "../api.js";
import { Card, Page, WORDS } from "../ui/index.ts";

// Assign jobs: a supervisor gives each open job (an operation of a released work order, not started yet) to an operator. The operator then sees it
// on their work list and as Next job at home. Picking an operator assigns at once (picking another moves the job); Take off removes the operator.
// The server books the operator for the job's time and refuses an operator who is already booked then, naming the job that holds them.

const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "Not scheduled");
const jobsWord = (n) => (n === 0 ? "No jobs" : n === 1 ? "1 job" : `${n} jobs`);

export default function AssignJobsPage() {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState({ kind: "", text: "" });
  const [busy, setBusy] = useState(null);
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [find, setFind] = useState("");

  const load = useCallback(async () => {
    try {
      setData(await mes.assignments());
      setLoadError("");
    } catch (error) {
      setLoadError(error?.message ?? WORDS.couldNotLoad);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const operators = data?.operators ?? [];
  const nameOf = (id) => operators.find((o) => o.id === id)?.name ?? "the operator";
  const term = find.trim().toLowerCase();
  const jobs = useMemo(
    () => (data?.jobs ?? []).filter((j) => (!onlyOpen || !j.operator) && (!term || `${j.work_order} ${j.operation} ${j.name} ${j.work_order_name ?? ""}`.toLowerCase().includes(term))),
    [data, onlyOpen, term]
  );

  async function act(job, operatorId) {
    const key = `${job.work_order}:${job.operation}`;
    setBusy(key);
    setMessage({ kind: "", text: "" });
    try {
      if (operatorId == null) {
        await mes.unassignOperator(job.work_order, job.operation);
        setMessage({ kind: "ok", text: `${job.work_order} ${job.operation} has no operator now.` });
      } else {
        await mes.assignOperator(job.work_order, job.operation, operatorId);
        setMessage({ kind: "ok", text: `${job.work_order} ${job.operation} is ${nameOf(operatorId)}'s: it is on their work list.` });
      }
      await load();
    } catch (error) {
      setMessage({ kind: "error", text: error?.message ?? "The job was not assigned." });
    } finally {
      setBusy(null);
    }
  }

  return (
    <Page title="Assign jobs" subtitle="Give each job to an operator: it is on their work list and their next job at home.">
      {loadError ? <p role="alert" className="text-danger">{loadError}</p> : null}
      {!data && !loadError ? <p className="text-muted">{WORDS.loading}</p> : null}
      {data ? (
        <>
          <section aria-label="Operators" className="flex flex-wrap gap-3">
            {operators.length ? operators.map((o) => (
              <Card key={o.id} className="flex min-w-40 flex-col gap-1">
                <span className="font-semibold">{o.name}</span>
                <span className="text-sm text-muted">{jobsWord(o.jobs)}</span>
              </Card>
            )) : <p className="text-muted">No operators yet: add people as operators under Resources.</p>}
          </section>

          <div className="flex flex-wrap items-end gap-4">
            <label className="field"><span>Find a job</span><input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Work order or job" /></label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} /> Only jobs without an operator</label>
          </div>

          {message.text ? <p role={message.kind === "error" ? "alert" : "status"} className={message.kind === "error" ? "text-danger" : "text-muted"}>{message.text}</p> : null}

          {!(data.jobs ?? []).length ? <p className="text-muted">No open jobs: release a work order to get jobs to assign.</p> : (
            <table aria-label="Open jobs">
              <thead><tr><th>Job</th><th>Where</th><th>Planned</th><th>Due</th><th>Operator</th><th /></tr></thead>
              <tbody>
                {jobs.map((j) => {
                  const key = `${j.work_order}:${j.operation}`;
                  return (
                    <tr key={key} data-job={key}>
                      <td>
                        <div>{`${j.work_order} · ${j.operation} ${j.name}`}</div>
                        {j.work_order_name ? <div className="text-sm text-muted">{j.work_order_name}</div> : null}
                      </td>
                      <td>{[j.work_centre, j.machines].filter(Boolean).join(" · ") || "—"}</td>
                      <td>{when(j.planned_start)}{j.planned_minutes ? <span className="text-sm text-muted">{` · ${j.planned_minutes} min`}</span> : null}</td>
                      <td>{j.due_date ?? "—"}</td>
                      <td>
                        <select
                          aria-label={`Operator for ${j.work_order} ${j.operation}`}
                          value={j.operator ? String(j.operator.id) : ""}
                          disabled={busy === key || !operators.length}
                          onChange={(e) => { if (e.target.value) void act(j, Number(e.target.value)); }}
                        >
                          <option value="">Not assigned</option>
                          {operators.map((o) => <option key={o.id} value={String(o.id)}>{o.name}</option>)}
                        </select>
                      </td>
                      <td>{j.operator ? <button type="button" className="btn ghost" disabled={busy === key} onClick={() => void act(j, null)}>Take off</button> : null}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {(data.jobs ?? []).length && !jobs.length ? <p className="text-muted">No job matches.</p> : null}
        </>
      ) : null}
    </Page>
  );
}
