import React, { useCallback, useEffect, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import Gantt from "../schedule/Gantt.jsx";
import ScheduleEditor from "../schedule/ScheduleEditor.jsx";
import AutoSchedulePanel from "./schedule/AutoSchedulePanel.jsx";
import MaterialBadge, { useMaterialOutlooks } from "./schedule/MaterialBadge.jsx";
import { VIEWS, conflictText, rangeFor, rangeQuery, shiftAnchor } from "../schedule/model.js";

// The planner's schedule: the operations booked on each resource over a day or a week, the queue of operations still to place, and the means
// to place one or move it (drag a bar sideways, or choose it and set the start). The server computes the end from the work centre's
// calendar, books every resource or none, and keeps the routing in order; this page shows its answer, including why a move was refused.

function useAsync(loader, key) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) => live && setState((s) => ({ status: "error", data: s.data, error })));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  return { ...state, reload: useCallback(() => setNonce((n) => n + 1), []) };
}

export default function SchedulePage() {
  const feedback = useFeedback();
  const [view, setView] = useState("day");
  const [anchor, setAnchor] = useState(() => new Date());
  const [type, setType] = useState("");
  const [target, setTarget] = useState(null);
  const [moveError, setMoveError] = useState(null);
  const [proposal, setProposal] = useState(null); // the placements of a run that has not been applied: drawn on the chart, nothing saved
  const range = rangeFor(view, anchor);
  const query = rangeQuery(range);

  const dispatch = useAsync(() => mes.dispatch(query), query);
  const resources = useAsync(() => mes.resources("?status=ACTIVE&pageSize=200"), "resources");
  const queue = useAsync(() => mes.scheduleQueue(), "queue");
  const items = dispatch.data?.items || [];
  const queued = queue.data?.items || [];
  const outlooks = useMaterialOutlooks(queued.map((q) => q.operation_id));
  const resourceList = resources.data?.items || [];
  const proposed = (proposal?.placements || []).map((p) => ({
    operation_id: p.operationId, work_order: p.workOrder, operation: p.operation, operation_name: "proposed", status: "PROPOSED", start: p.start, end: p.end,
    resources: p.resourceIds.map((id) => ({ id, code: resourceList.find((r) => Number(r.id) === Number(id))?.code })),
  }));
  const reloadAll = () => {
    dispatch.reload();
    queue.reload();
  };

  const move = async (item, start) => {
    setMoveError(null);
    try {
      await mes.schedule(item.work_order, item.operation, { start, resource_ids: (item.resources || []).map((r) => Number(r.id)) });
      feedback.success(`Moved ${item.work_order} ${item.operation}.`);
    } catch (e) {
      setMoveError(e);
    } finally {
      reloadAll(); // a refused move leaves the bar where it was
    }
  };

  const selectedId = target?.kind === "scheduled" ? target.item.operation_id : null;
  const types = [...new Set((resources.data?.items || []).map((r) => r.resource_type))].sort();

  return (
    <div className="sc-page">
      <div className="page-head">
        <div>
          <h2>Schedule</h2>
          <p className="muted">Operations on each resource, in your local time. Drag a bar sideways to move it, or choose it to set the start and the resources.</p>
        </div>
      </div>
      <div className="row">
        <div className="pb-tabs" role="group" aria-label="Range">
          {Object.entries(VIEWS).map(([key, v]) => (
            <button key={key} type="button" className={`btn ${view === key ? "" : "ghost"}`} aria-pressed={view === key} onClick={() => setView(key)}>
              {v.label}
            </button>
          ))}
        </div>
        <div className="pb-tabs">
          <button type="button" className="btn ghost" aria-label="Earlier" onClick={() => setAnchor(shiftAnchor(anchor, view, -1))}>
            ◀
          </button>
          <button type="button" className="btn ghost" onClick={() => setAnchor(shiftAnchor(anchor, view, 0))}>
            Today
          </button>
          <button type="button" className="btn ghost" aria-label="Later" onClick={() => setAnchor(shiftAnchor(anchor, view, 1))}>
            ▶
          </button>
        </div>
        <strong className="sc-range">
          {range.from.toLocaleDateString()}
          {view === "week" ? ` to ${new Date(range.to.getTime() - 1).toLocaleDateString()}` : ""}
        </strong>
        <label className="field">
          <span>Show</span>
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All resources</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t.charAt(0) + t.slice(1).toLowerCase()}s
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorNotice error={moveError} ctx={{ method: "POST" }} onDismiss={() => setMoveError(null)} />
      {moveError && conflictText(moveError) ? <p className="sf-errors">{conflictText(moveError)}</p> : null}
      <DataState loading={dispatch.status === "loading" || resources.status === "loading"} error={dispatch.error || resources.error} hasData={Boolean(resources.data && dispatch.data)} noun="the schedule" onRetry={reloadAll}>
        <Gantt items={[...items, ...proposed]} resources={resources.data?.items || []} range={range} view={view} type={type} selectedId={selectedId} onSelect={(item) => setTarget({ kind: "scheduled", item })} onMove={move} />
      </DataState>
      {target ? (
        <ScheduleEditor
          key={`${target.kind}-${target.item.operation_id}`}
          target={target}
          resources={resources.data?.items || []}
          onClose={() => setTarget(null)}
          onDone={async () => {
            setTarget(null);
            reloadAll();
          }}
        />
      ) : null}
      <AutoSchedulePanel onProposal={setProposal} onApplied={() => { setProposal(null); reloadAll(); }} />
      <section className="panel" aria-label="To schedule">
        <div className="panel-head">
          <h3>To schedule</h3>
          <span className="muted">{queue.data ? `${queue.data.total} operation${queue.data.total === 1 ? "" : "s"}` : ""}</span>
        </div>
        <DataState loading={queue.status === "loading"} error={queue.error} hasData={queued.length > 0} noun="operations to schedule" emptyTitle="Everything is scheduled" emptyMessage="Operations of released work orders that have no start yet appear here, most urgent first." onRetry={queue.reload}>
          <table aria-label="To schedule operations">
            <thead>
              <tr>
                <th>Work order</th>
                <th>Operation</th>
                <th>Work centre</th>
                <th>Planned</th>
                <th>Due</th>
                <th>Material</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {queued.map((q) => (
                <tr key={q.operation_id}>
                  <td>
                    {q.work_order} <span className="muted">{q.work_order_name}</span>
                  </td>
                  <td>
                    {q.operation} {q.operation_name}
                  </td>
                  <td>{q.work_centre}</td>
                  <td>{Math.round(q.planned_minutes)} min</td>
                  <td>{q.due_date || ""}</td>
                  <td><MaterialBadge outlook={outlooks[q.operation_id]} /></td>
                  <td>
                    <button type="button" className="btn secondary" aria-label={`Schedule ${q.work_order} ${q.operation}`} onClick={() => setTarget({ kind: "queue", item: q })}>
                      Schedule
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </DataState>
      </section>
    </div>
  );
}
