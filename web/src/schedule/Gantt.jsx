import React, { useRef, useState } from "react";
import { VIEWS, axisWidth, barGeometry, canMove, lanesFor, movedStart, ticks } from "./model.js";

// The chart: one lane per resource, one bar per operation booked to it, on a time axis. A pending bar can be dragged sideways to move it (it
// snaps to the step of the view); the page asks the server, which recomputes the end from the work centre's calendar and refuses a clash.
// Every bar is also a button: choosing it opens the editor, so moving never depends on dragging.

export default function Gantt({ items, resources, range, view, type, selectedId, onSelect, onMove }) {
  const { pxPerMinute, stepMinutes } = VIEWS[view];
  const lanes = lanesFor(items, resources, { type });
  const width = axisWidth(range, pxPerMinute);
  const [drag, setDrag] = useState(null);
  const ref = useRef(null);
  const justDragged = useRef(false);

  const down = (e, item) => {
    if (!canMove(item)) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    ref.current = { id: item.operation_id, x: e.clientX, moved: false };
    setDrag({ id: item.operation_id, dx: 0 });
  };
  const move = (e) => {
    const d = ref.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    if (Math.abs(dx) > 4) d.moved = true;
    setDrag({ id: d.id, dx });
  };
  const up = (e, item) => {
    const d = ref.current;
    ref.current = null;
    setDrag(null);
    if (!d || !d.moved) return;
    justDragged.current = true;
    const start = movedStart(item, e.clientX - d.x, pxPerMinute, stepMinutes);
    if (start) onMove(item, start);
  };
  const click = (item) => {
    if (justDragged.current) {
      justDragged.current = false;
      return;
    }
    onSelect(item);
  };

  if (!lanes.length) return <p className="muted">No resources to show. Add machines or operators in the factory structure.</p>;
  return (
    <div className="gt" role="region" aria-label="Schedule">
      <div className="gt-scroll">
        <div className="gt-row gt-head">
          <div className="gt-label" />
          <div className="gt-track" style={{ width }}>
            {ticks(range, view).map((t) => (
              <span key={t.minute} className="gt-tick" style={{ left: t.minute * pxPerMinute }}>
                {t.label}
              </span>
            ))}
          </div>
        </div>
        {lanes.map((lane) => (
          <div className="gt-row" key={lane.id} role="group" aria-label={`Lane ${lane.code}`}>
            <div className="gt-label">
              <strong>{lane.code}</strong>
              <span className="muted">{lane.type.toLowerCase()}</span>
            </div>
            <div className="gt-track" style={{ width }}>
              {lane.bars.map((item) => {
                const g = barGeometry(item, range, pxPerMinute);
                const dragging = drag && drag.id === item.operation_id;
                return (
                  <button
                    key={item.operation_id}
                    type="button"
                    className={`gt-bar ${String(item.status).toLowerCase()}${item.operation_id === selectedId ? " selected" : ""}${canMove(item) ? " movable" : ""}${g.startsBefore ? " cut-left" : ""}${g.endsAfter ? " cut-right" : ""}`}
                    style={{ left: g.left, width: g.width, transform: dragging ? `translateX(${drag.dx}px)` : undefined }}
                    aria-label={`${item.work_order} ${item.operation}`}
                    aria-pressed={item.operation_id === selectedId}
                    title={`${item.work_order} ${item.operation} ${item.operation_name}`}
                    onPointerDown={(e) => down(e, item)}
                    onPointerMove={move}
                    onPointerUp={(e) => up(e, item)}
                    onClick={() => click(item)}
                  >
                    {item.work_order} {item.operation}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
