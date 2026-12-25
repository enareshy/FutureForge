// Today's missions (D12): the person's three missions, each the work that is waiting, with how far it is cleared, and a small team board. No penalties: points only grow.
// The board lists departments, not people (the customer can choose otherwise in settings). Everything comes from one call; nothing here decides what a mission is.
import * as React from "react";
import { Link } from "react-router-dom";
import { personas } from "../api.js";
import { useLive } from "../live/useLive.ts";
import { Badge, Card, CardTitle, cn } from "../ui/index.ts";

export interface MissionItem { key: string; title: string; text: string; to: string; remaining: number; cleared: number; state: "open" | "cleared" | "clear"; progress: number; points: number; shared: boolean }
export interface MissionsData {
  enabled: boolean; items: MissionItem[]; points_today: number; persona: { code: string; name: string } | null;
  board: null | { enabled: boolean; departments: Array<{ key: string; label: string; points_today: number; points_week: number; missions_cleared: number; missions_today: number; on_time_bonus?: number }>; people: null | Array<{ name: string; department: string; points: number }> };
}

export function MissionList({ data, touch }: { data: MissionsData; touch?: boolean }) {
  if (!data.enabled || data.items.length === 0) return null;
  return (
    <section aria-label="Today's missions" className="flex flex-col gap-3" data-missions>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-xl font-semibold">Today's missions</h2>
        <span className="text-sm text-muted" data-points>{data.points_today} point{data.points_today === 1 ? "" : "s"} today</span>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        {data.items.map((m) => (
          <Link key={m.key} to={m.to} className="block no-underline" data-mission={m.key} data-state={m.state}>
            <Card className={cn("flex h-full flex-col gap-2 transition-colors hover:border-accent", touch && "min-h-28")}>
              <div className="flex items-start justify-between gap-2">
                <CardTitle>{m.title}</CardTitle>
                {m.state === "open" ? null : <Badge tone="good">{m.state === "cleared" ? "Done" : "All clear"}</Badge>}
              </div>
              <p className="text-sm text-muted">
                {m.state === "open" ? `${m.remaining} left · ${m.text}` : m.state === "cleared" ? `Cleared today: ${m.cleared} · +${m.points} points` : `Nothing waiting · ${m.text}`}
              </p>
              <div className="mt-auto h-2 w-full overflow-hidden rounded-full bg-border" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(m.progress * 100)} aria-label={`${m.title}: ${Math.round(m.progress * 100)} percent`}>
                <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${Math.round(m.progress * 100)}%` }} />
              </div>
            </Card>
          </Link>
        ))}
      </div>
    </section>
  );
}

export function TeamBoard({ data }: { data: MissionsData }) {
  const b = data.board;
  if (!b || !b.enabled || b.departments.length === 0) return null;
  return (
    <section aria-label="Team board" className="flex flex-col gap-3" data-board>
      <h2 className="text-xl font-semibold">Team board</h2>
      <Card className="flex flex-col gap-2">
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {b.departments.map((d) => (
            <li key={d.key} className="flex items-center justify-between gap-3" data-team={d.key}>
              <span className="font-medium">{d.label}</span>
              <span className="text-sm text-muted">{d.points_today} today · {d.points_week} this week · {d.missions_cleared} of {d.missions_today} missions cleared{d.on_time_bonus ? ` · on-time bonus ${d.on_time_bonus}` : ""}</span>
            </li>
          ))}
        </ul>
        {b.people ? (
          <div className="border-t border-border pt-2" data-people>
            <div className="text-sm font-semibold">Points of people (chosen by your administrator)</div>
            <ul className="m-0 list-none p-0 text-sm text-muted">{b.people.map((p) => <li key={`${p.name}${p.department}`}>{p.name} · {p.department} · {p.points}</li>)}</ul>
          </div>
        ) : null}
      </Card>
    </section>
  );
}

/** The missions of the signed-in person and the team board; follows live changes so clearing work shows at once. */
export function DailyMissions({ touch }: { touch?: boolean }) {
  const [data, setData] = React.useState<MissionsData | null>(null);
  const load = React.useCallback(() => { Promise.resolve(personas.missions()).then(setData).catch(() => setData(null)); }, []);
  React.useEffect(load, [load]);
  useLive("*", load);
  if (!data || !data.enabled) return null;
  return (
    <div className="flex flex-col gap-6">
      <MissionList data={data} touch={touch} />
      <TeamBoard data={data} />
    </div>
  );
}
