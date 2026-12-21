import React, { useMemo } from "react";
import { corners } from "../../../shared/layout/geometry.ts";
import { STATE_COLORS } from "../world/living/liveModel.js";

// The layout seen from above, drawn in SVG: what the factory page shows, read-only, when the browser cannot draw 3D (no WebGL). Same layout, same parts,
// same colours for machine states; nothing to install.

const FILL = { machine: "#5b6b8c", workstation: "#8a6d4f", conveyor: "#3a3f4a", storage: "#9a7b4f", wall: "#6b7078", door: "#b08a4f", column: "#4b5058" };
const pts = (o) => corners(o).map((p) => `${round(p.x)},${round(p.y)}`).join(" ");
const round = (n) => Math.round(n * 100) / 100;

export default function Plan2D({ layout, lookup, stateOf = null, selection = [], onPick, title = "Factory layout, seen from above" }) {
  const { floor, objects } = layout;
  const paint = useMemo(() => objects.filter((o) => lookup(o.item)?.paint), [objects, lookup]);
  const solid = useMemo(() => objects.filter((o) => !lookup(o.item)?.paint || (lookup(o.item)?.parts || []).length), [objects, lookup]);
  const sel = new Set(selection);
  return (
    <figure className="f3-plan2d" data-testid="plan-2d">
      <svg viewBox={`-1 -1 ${floor.w + 2} ${floor.d + 2}`} role="img" aria-label={title} preserveAspectRatio="xMidYMid meet">
        <rect x={0} y={0} width={floor.w} height={floor.d} fill="#e7e5e1" stroke="#8d939a" strokeWidth={0.12} />
        {paint.map((o) => {
          const p = lookup(o.item).paint;
          return <polygon key={`p:${o.key}`} points={pts(o)} fill={p.color} fillOpacity={p.style === "aisle" ? 0.18 : p.style === "outline" ? 0 : 0.3} stroke={p.color} strokeWidth={0.12} />;
        })}
        {solid.map((o) => {
          const state = stateOf?.(o);
          return (
            <g key={o.key} role={onPick ? "button" : undefined} tabIndex={onPick ? 0 : undefined} aria-label={`${o.name || o.item}${state ? `, ${state}` : ""}`}
              onClick={onPick ? () => onPick(o.key) : undefined} onKeyDown={onPick ? (e) => (e.key === "Enter" || e.key === " ") && onPick(o.key) : undefined}>
              <polygon points={pts(o)} fill={FILL[o.type] || "#7b8794"} stroke={sel.has(o.key) ? "#2f7bf6" : state ? STATE_COLORS[state] : "#2b3038"} strokeWidth={sel.has(o.key) || state ? 0.25 : 0.06} />
              {o.w * o.d >= 2 ? <text x={o.x} y={o.y} fontSize={Math.min(0.9, Math.max(0.45, o.w / 6))} textAnchor="middle" dominantBaseline="middle" fill="#fff">{o.name || ""}</text> : null}
            </g>
          );
        })}
      </svg>
      <figcaption className="muted">Seen from above. This browser cannot draw 3D, so the plan is shown flat and cannot be changed here.</figcaption>
    </figure>
  );
}
