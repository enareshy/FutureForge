// Me (D21): the person's own level in their role and XP bar, points this week, the last ten rewards with what earned them (each a link to the record),
// today's missions and the team board (departments, as the missions show it). A "Game features" switch hides points and levels from this person's own
// screens. Nobody else sees this page's numbers: the level is the person's alone.
import * as React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { personas } from "../api.js";
import { Button, Card, Page, WORDS } from "../ui/index.ts";

const HIDE_KEY = "ff.game.hidden";
export const gameHidden = () => { try { return window.localStorage.getItem(HIDE_KEY) === "1"; } catch { return false; } };
const KIND_WORDS: Record<string, string> = { decision: "A decision made", event_cleared: "An event cleared", delivery_received: "A delivery received", job_ended: "A job ended", on_time_bonus: "On-time bonus" };
const DailyMissions = React.lazy(() => import("../missions/DailyMissions.tsx").then((m) => ({ default: m.DailyMissions })));

export function XpBar({ level }: { level: any }) {
  if (!level) return null;
  return (
    <div className="flex min-w-40 flex-col gap-1" data-xp>
      <span className="text-sm font-semibold">{level.name}</span>
      <span className="h-2 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-label={`${level.name}: ${level.points_total} XP`} aria-valuenow={Math.round(level.share * 100)} aria-valuemin={0} aria-valuemax={100}>
        <span className="block h-full bg-gold" style={{ width: `${Math.round(level.share * 100)}%` }} />
      </span>
      <span className="text-xs text-muted">{level.points_total} XP{level.next ? ` · ${level.next - level.points_total} to the next level` : ""}</span>
    </div>
  );
}

export function MePage() {
  const [data, setData] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  const [hidden, setHidden] = React.useState(gameHidden);
  React.useEffect(() => { personas.game().then(setData).catch((e: any) => setError(e?.message ?? WORDS.couldNotLoad)); }, []);
  const toggle = () => { const next = !hidden; setHidden(next); try { window.localStorage.setItem(HIDE_KEY, next ? "1" : "0"); } catch { /* storage blocked */ } };
  return (
    <Page title="Me">
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {!data && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
      {data && !data.enabled ? <p className="text-muted" data-game-off>Points and levels are switched off for your company.</p> : null}
      {data?.enabled ? (
        <div className="flex flex-col gap-5">
          <label className="flex items-center gap-2 self-start"><input type="checkbox" checked={!hidden} onChange={toggle} data-game-features /> Game features (points and levels on my screens)</label>
          {!hidden ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                {data.level ? <Card><XpBar level={data.level} /></Card> : null}
                <Card><span className="text-sm text-muted">Points this week</span><p className="text-3xl font-bold text-gold" data-points-week>{data.points_week}</p></Card>
              </div>
              <section aria-label="Last rewards">
                <h2 className="font-heading text-xl font-semibold">Last rewards</h2>
                {!data.rewards.length ? <p className="text-muted">No rewards yet: clearing real work earns them.</p> : (
                  <ul className="flex flex-col gap-2">
                    {data.rewards.map((r: any, i: number) => (
                      <li key={i} className="flex items-center justify-between gap-3 rounded-ui border border-border p-3" data-reward={r.kind}>
                        <span>{KIND_WORDS[r.kind] ?? r.kind}{r.team ? " (your team)" : ""}{r.link ? <> · <Link to={r.link} className="underline">{r.source_id}</Link></> : null}</span>
                        <span className="font-bold text-gold">+{r.points}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          ) : <p className="text-muted">Points and levels are hidden on your screens. The work is the same.</p>}
          <React.Suspense fallback={null}><DailyMissions /></React.Suspense>
          <Link to="/team?tv=1" className="underline">The team board on a wall screen</Link>
        </div>
      ) : null}
    </Page>
  );
}

/** The team board for a wall screen (?tv=1): departments only, large. */
export function TeamPage() {
  const [params] = useSearchParams();
  const tv = params.get("tv") === "1";
  const [data, setData] = React.useState<any>(null);
  React.useEffect(() => {
    const load = () => personas.missions().then(setData).catch(() => setData(null));
    load();
    const t = tv ? setInterval(load, 60000) : null;
    return () => { if (t) clearInterval(t); };
  }, [tv]);
  const b = data?.board;
  return (
    <div className={tv ? "flex min-h-full flex-col gap-6 p-10 text-2xl" : "flex flex-col gap-4"} data-team-page={tv ? "tv" : ""}>
      <h1 className="font-heading text-4xl font-semibold">Team board</h1>
      {!b?.enabled ? <p className="text-muted">The team board is switched off.</p> : (
        <ul className="grid gap-4 md:grid-cols-2">
          {b.departments.map((d: any) => (
            <li key={d.key}><Card className="flex flex-col gap-2" data-team={d.key}><span className="font-heading text-2xl font-semibold">{d.label}</span><span>{d.points_today} today · {d.points_week} this week</span><span className="text-muted">{d.missions_cleared} of {d.missions_today} missions cleared{d.on_time_bonus ? ` · on-time bonus ${d.on_time_bonus}` : ""}</span></Card></li>
          ))}
        </ul>
      )}
      {!tv ? <Button asChild variant="ghost" className="self-start"><Link to="/team?tv=1">Show on a wall screen</Link></Button> : null}
    </div>
  );
}
export default MePage;
