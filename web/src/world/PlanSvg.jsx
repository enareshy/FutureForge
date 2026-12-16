import React, { useMemo } from "react";
import { boxFaces, buildPlan, paintOrder, pointsText, viewBoxOf } from "../factory/model.js";
import { stateOf, heatColor } from "./worldModel.js";

const SCALE = 6;

/** The plant as a flat isometric drawing: the view used when the browser cannot draw 3D, and a quick look for small screens. Same live colours as the 3D view. */
export default function PlanSvg({ tree, resources, machines, selectedId, onSelect, heat = false }) {
  const live = useMemo(() => new Map((machines || []).map((m) => [m.resource_id, m])), [machines]);
  const boxes = useMemo(() => paintOrder(buildPlan(tree?.[0] || null, resources)), [tree, resources]);
  if (!boxes.length) return <p className="muted">Nothing to draw yet.</p>;
  return (
    <svg className="fy-plan world-plan2d" viewBox={viewBoxOf(boxes, SCALE)} role="group" aria-label="Plant plan, flat view">
      {boxes.map((b) => {
        const f = boxFaces(b, SCALE);
        const m = b.kind === "resource" ? live.get(b.id) : null;
        const fill = m ? (heat ? heatColor(m.load_percent) : stateOf(m).color) : undefined;
        const pick = b.kind === "resource" ? () => onSelect?.(b.id) : undefined;
        return (
          <g key={b.key} className={`fy-box ${b.kind} ${selectedId === b.id ? "here" : ""} ${m?.late ? "late" : ""}`} data-state={m?.state} onClick={pick} role={pick ? "button" : undefined} tabIndex={pick ? 0 : undefined} aria-label={pick ? `${b.label}: ${stateOf(m).label}` : undefined} onKeyDown={pick ? (e) => (e.key === "Enter" || e.key === " ") && pick() : undefined}>
            <polygon points={pointsText(f.left)} style={fill ? { fill, opacity: 0.8 } : undefined} />
            <polygon points={pointsText(f.right)} style={fill ? { fill } : undefined} />
            <polygon points={pointsText(f.top)} style={fill ? { fill } : undefined} />
          </g>
        );
      })}
    </svg>
  );
}
