import React, { useCallback, useEffect, useState } from "react";
import { mes } from "../api.js";
import ErrorNotice from "../components/ErrorNotice.jsx";
import { DataState } from "../components/states/States.jsx";
import { useFeedback } from "../feedback/FeedbackProvider.jsx";
import DataTable from "../components/DataTable.jsx";
import Gantt from "../schedule/Gantt.jsx";
import { Banner, Button, Drawer, Page, Select } from "../ui/index.ts";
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

  const [autoOpen, setAutoOpen] = useState(false);
  const seg = (on) => `h-10 cursor-pointer border-0 px-4 text-sm font-semibold ${on ? "bg-accent text-accent-foreground" : "bg-surface text-foreground hover:bg-surface-2"}`;
  const dateText = (d) => d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const queuedCount = queue.data?.total ?? 0;

  const queueColumns = [
    { key: "work_order", header: "Work order", render: (q) => <span><span className="font-semibold">{q.work_order}</span> <span className="block text-xs text-muted">{q.work_order_name}</span></span> },
    { key: "operation", header: "Operation", render: (q) => <span>{q.operation} <span className="text-muted">{q.operation_name}</span></span> },
    { key: "work_centre", header: "Work centre" },
    { key: "planned_minutes", header: "Planned", align: "right", render: (q) => <span className="tabular-nums">{Math.round(q.planned_minutes)} min</span> },
    { key: "due_date", header: "Due", render: (q) => q.due_date || <span className="text-muted">No date</span> },
    { key: "material", header: "Material", render: (q) => <MaterialBadge outlook={outlooks[q.operation_id]} /> },
    { key: "act", header: "", align: "right", render: (q) => <Button size="small" variant="secondary" aria-label={`Schedule ${q.work_order} ${q.operation}`} onClick={() => setTarget({ kind: "queue", item: q })}>Schedule</Button> },
  ];

  return (
    <Page>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="m-0 text-2xl font-semibold">Schedule</h1>
          <p className="m-0 mt-1 text-sm text-muted">Operations on each resource, in your local time. Drag a bar sideways to move it, or choose it to set the start and the resources.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => document.getElementById("sc-queue")?.scrollIntoView({ behavior: "smooth" })}>
            To schedule{queue.data ? ` (${queuedCount})` : ""}
          </Button>
          <Button variant={autoOpen ? "secondary" : "primary"} aria-expanded={autoOpen} onClick={() => setAutoOpen((o) => !o)}>{autoOpen ? "Hide auto schedule" : "Auto schedule"}</Button>
        </div>
      </div>

      {autoOpen ? <AutoSchedulePanel onProposal={setProposal} onApplied={() => { setProposal(null); reloadAll(); }} /> : null}

      <div className="flex flex-wrap items-center gap-3">
        <div className="inline-flex overflow-hidden rounded-ui border border-solid border-border" role="group" aria-label="Range">
          {Object.entries(VIEWS).map(([key, v]) => (
            <button key={key} type="button" className={seg(view === key)} aria-pressed={view === key} onClick={() => setView(key)}>{v.label}</button>
          ))}
        </div>
        <div className="inline-flex items-center gap-1">
          <Button size="small" variant="secondary" aria-label="Earlier" onClick={() => setAnchor(shiftAnchor(anchor, view, -1))}>‹</Button>
          <Button size="small" variant="secondary" onClick={() => setAnchor(shiftAnchor(anchor, view, 0))}>Today</Button>
          <Button size="small" variant="secondary" aria-label="Later" onClick={() => setAnchor(shiftAnchor(anchor, view, 1))}>›</Button>
        </div>
        <strong className="text-base">
          {dateText(range.from)}
          {view === "week" ? ` – ${dateText(new Date(range.to.getTime() - 1))}` : ""}
        </strong>
        <Select aria-label="Show" className="ml-auto h-10 w-auto text-sm" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All resources</option>
          {types.map((t) => <option key={t} value={t}>{t.charAt(0) + t.slice(1).toLowerCase()}s</option>)}
        </Select>
      </div>

      <ErrorNotice error={moveError} ctx={{ method: "POST" }} onDismiss={() => setMoveError(null)} />
      {moveError && conflictText(moveError) ? <Banner tone="alert">{conflictText(moveError)}</Banner> : null}
      {proposal ? <Banner tone="info">The proposed schedule is drawn on the chart. Nothing is saved until you apply it.</Banner> : null}
      <DataState loading={dispatch.status === "loading" || resources.status === "loading"} error={dispatch.error || resources.error} hasData={Boolean(resources.data && dispatch.data)} noun="the schedule" onRetry={reloadAll}>
        <Gantt items={[...items, ...proposed]} resources={resources.data?.items || []} range={range} view={view} type={type} selectedId={selectedId} onSelect={(item) => setTarget({ kind: "scheduled", item })} onMove={move} />
      </DataState>

      <Drawer open={Boolean(target)} onClose={() => setTarget(null)} title={target ? `${target.item.work_order} ${target.item.operation}` : ""}>
        {target ? (
          <ScheduleEditor
            key={`${target.kind}-${target.item.operation_id}`}
            target={target}
            resources={resources.data?.items || []}
            embedded
            onClose={() => setTarget(null)}
            onDone={async () => {
              setTarget(null);
              reloadAll();
            }}
          />
        ) : null}
      </Drawer>

      <section id="sc-queue" className="flex flex-col gap-3" aria-label="To schedule">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="m-0 text-lg font-semibold">To schedule</h2>
          <span className="text-sm text-muted">{queue.data ? `${queuedCount} operation${queuedCount === 1 ? "" : "s"}` : ""}</span>
        </div>
        <DataTable
          label="To schedule operations"
          noun="operations to schedule"
          columns={queueColumns}
          rows={queued}
          rowKey={(q) => q.operation_id}
          loading={queue.status === "loading"}
          error={queue.error}
          onRetry={queue.reload}
          emptyMessage="Everything is scheduled. Operations of released work orders that have no start yet appear here, most urgent first."
        />
      </section>
    </Page>
  );
}
