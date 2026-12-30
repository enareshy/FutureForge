// The project graph: a column per stage (project, requirements, quotes and orders, products, production, purchasing, costs, dispatch), each record a
// button that opens it, lines from the records to what they lead to. Shared records (a purchase several projects use) are dashed and carry the
// project's share. A long column shows its first 12 and the rest on request; records the person may not open are counted, not shown.
import * as React from "react";
import { layout, money, stageColumns, type Graph } from "./model.ts";

const COLUMN = 200;
const ROW = 64;
const TOP = 44;
const SHOWN = 12;

export function ProjectGraph({ graph, currency = "", onOpen }: { graph: Graph; currency?: string; onOpen: (href: string) => void }) {
  const [open, setOpen] = React.useState<Record<string, boolean>>({});
  const all = stageColumns(graph);
  const columns = all.map((c) => ({ ...c, more: Math.max(0, c.nodes.length - SHOWN), nodes: open[c.key] ? c.nodes : c.nodes.slice(0, SHOWN) }));
  const pos = layout(columns, { width: COLUMN * columns.length, rowHeight: ROW, top: TOP });
  const tallest = Math.max(1, ...columns.map((c) => c.nodes.length + (c.more && !open[c.key] ? 1 : 0) + (c.hidden ? 1 : 0)));
  const width = COLUMN * Math.max(1, columns.length);
  const height = TOP + tallest * ROW + 16;
  const share = new Map(graph.edges.filter((e) => e.share).map((e) => [e.to, e.share!]));
  const edges = graph.edges.filter((e) => pos[e.from] && pos[e.to]);

  return (
    <div className="overflow-x-auto" data-project-graph>
      <div className="relative" style={{ width, height }}>
        <svg className="pointer-events-none absolute inset-0" width={width} height={height} aria-hidden>
          {edges.map((e) => {
            const a = pos[e.from], b = pos[e.to];
            const x1 = a.x + 80, y1 = a.y + 22, x2 = b.x - 80, y2 = b.y + 22;
            const mid = (x1 + x2) / 2;
            return <path key={`${e.from}-${e.to}-${e.kind}`} d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`} fill="none" stroke="currentColor" strokeOpacity={0.35} strokeDasharray={e.share ? "5 4" : undefined} />;
          })}
        </svg>
        {columns.map((c, i) => (
          <div key={c.key} role="group" aria-label={c.label} className="absolute" style={{ left: i * COLUMN, top: 0, width: COLUMN }}>
            <div className="px-2 text-xs font-semibold text-muted" style={{ height: TOP - 8 }}>
              {c.label} <span className="font-normal">({c.count})</span>
            </div>
            {c.nodes.map((n) => {
              const p = pos[n.id];
              const s = share.get(n.id);
              return (
                <button
                  key={n.id}
                  type="button"
                  data-shared={n.shared ? "true" : "false"}
                  title={n.shared ? "Shared with other projects" : undefined}
                  onClick={() => n.href && onOpen(n.href)}
                  className={`absolute flex flex-col items-start rounded-lg border bg-surface px-2 py-1 text-left text-xs hover:border-accent focus:outline-none focus:ring-2 focus:ring-accent ${n.shared ? "border-dashed" : ""}`}
                  style={{ left: 20, top: p.y, width: 160, height: 48 }}
                >
                  <span className="truncate font-semibold" style={{ maxWidth: 148 }}>{n.number}</span>
                  <span className="truncate text-muted" style={{ maxWidth: 148 }}>{n.label}</span>
                  {s ? <span className="text-muted">{money(s.amount, currency)}</span> : null}
                </button>
              );
            })}
            {c.more && !open[c.key] ? (
              <button type="button" className="absolute text-xs underline" style={{ left: 20, top: TOP + c.nodes.length * ROW }} onClick={() => setOpen((o) => ({ ...o, [c.key]: true }))}>
                {`Show ${c.more} more`}
              </button>
            ) : null}
            {c.hidden ? (
              <p className="absolute m-0 text-xs text-muted" style={{ left: 20, top: TOP + (c.nodes.length + (c.more && !open[c.key] ? 1 : 0)) * ROW }}>{`${c.hidden} more you may not open`}</p>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
