// The places on the flat map (D16): the same places, lights and quest marks as the 3D home, drawn from above in SVG, clickable the same way. Used on phones by
// default, and wherever WebGL is missing or too slow. With no layout the places are a plain list.
import * as React from "react";
import { corners } from "../../../shared/layout/geometry.ts";
import { LIGHT_COLOR, type PlaceView } from "./placesModel.ts";

const pts = (o: any) => corners(o).map((p) => `${Math.round(p.x * 100) / 100},${Math.round(p.y * 100) / 100}`).join(" ");

export function PlaceMap({ floor, objects = [], places, selected, onSelect }: { floor: { w: number; d: number } | null; objects?: any[]; places: PlaceView[]; selected: string | null; onSelect: (key: string) => void }) {
  // as in 3D: a department the person may not read is not drawn on the map; it is listed below with "Not shared with you"
  const drawn = places.filter((p) => p.outline && !p.restricted);
  const off = places.filter((p) => !p.outline || p.restricted);
  return (
    <div className="flex flex-col gap-3" data-testid="place-map">
      {floor && drawn.length ? (
        <svg viewBox={`-1 -1 ${floor.w + 2} ${floor.d + 2}`} className="w-full rounded-ui border border-border bg-surface-2" role="group" aria-label="Your factory, seen from above">
          <rect x={0} y={0} width={floor.w} height={floor.d} fill="#13213A" stroke="#23365A" strokeWidth={0.15} />
          {objects.filter((o) => ["machine", "workstation", "storage", "conveyor", "dock"].includes(o.type)).map((o) => <polygon key={o.key} points={pts(o)} fill="#23365A" stroke="#33496f" strokeWidth={0.06} />)}
          {drawn.map((p) => {
            const o = p.outline!;
            const w = o.x1 - o.x0, d = o.y1 - o.y0;
            const font = Math.max(0.9, Math.min(2.2, w / 9));
            return (
              <g key={p.key} role="button" tabIndex={0} aria-pressed={selected === p.key} data-place={p.key} data-light={p.light}
                aria-label={`${p.name}: ${p.light_word}${p.quest_count ? `, ${p.quest_count} quest${p.quest_count === 1 ? "" : "s"}` : ""}`}
                onClick={() => onSelect(p.key)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(p.key); } }} className="cursor-pointer">
                <rect x={o.x0} y={o.y0} width={w} height={d} rx={0.6} fill={p.helper.color} fillOpacity={selected === p.key ? 0.3 : 0.16} stroke={LIGHT_COLOR[p.light]} strokeWidth={selected === p.key ? 0.4 : 0.25} />
                <text x={o.x0 + w / 2} y={o.y0 + d / 2} textAnchor="middle" dominantBaseline="middle" fontSize={font} fontWeight={600} fill="#F1F5F9">{p.name}</text>
                <text x={o.x0 + w / 2} y={o.y0 + d / 2 + font * 1.2} textAnchor="middle" dominantBaseline="middle" fontSize={font * 0.75} fill="#CBD5E1">{p.light_word}</text>
                {p.quest_count > 0 ? (
                  <g data-quest-mark={p.key}>
                    <circle cx={o.x1 - 1} cy={o.y0 + 1} r={1.1} fill="#F5B83D" />
                    <text x={o.x1 - 1} y={o.y0 + 1.05} textAnchor="middle" dominantBaseline="middle" fontSize={1.2} fontWeight={700} fill="#0B1426">{p.quest_count}</text>
                  </g>
                ) : null}
              </g>
            );
          })}
        </svg>
      ) : null}
      {off.length || !floor ? (
        <ul className="grid gap-2 sm:grid-cols-2" aria-label={floor && drawn.length ? "Other places" : "Places"}>
          {(floor && drawn.length ? off : places).map((p) => (
            <li key={p.key}>
              <button type="button" onClick={() => onSelect(p.key)} aria-pressed={selected === p.key} data-place={p.key} data-light={p.light}
                className="flex min-h-14 w-full items-center gap-3 rounded-ui border border-border bg-surface px-3 text-left hover:border-accent">
                <span aria-hidden className="h-3 w-3 shrink-0 rounded-full" style={{ background: LIGHT_COLOR[p.light] }} />
                <span className="flex-1"><span className="block font-semibold">{p.name}</span><span className="block text-sm text-muted">{p.light_word}</span></span>
                {p.quest_count > 0 ? <span className="rounded-full bg-gold px-2 font-bold text-[#0B1426]" data-quest-mark={p.key}>{p.quest_count}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
export default PlaceMap;
