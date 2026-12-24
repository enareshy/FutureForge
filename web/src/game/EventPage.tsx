// An event quest (D18): an open plan alert played as a short guided event. Four steps: the story (the helper of the event's place tells what happened,
// with three facts from the source records), what it hits (the customer orders and work orders), pick your move (the ready fixes with their chance of
// keeping every order on time, from the plan previews and, after "Play 30 days forward", from the simulator), and cleared (what will happen, then Go).
// Everything is the existing engine: this page reads /api/game/events/:id and calls the plan previews and notifications through it.
import * as React from "react";
import { Link, useParams } from "react-router-dom";
import { gameEvents } from "../api.js";
import { Badge, Button, Card, WORDS, cn, useLayout } from "../ui/index.ts";
import { Helper } from "./Helper.tsx";
import { HELPER_LINE } from "./PlaceCard.tsx";
import "./game.css";

const STEPS = ["The story", "What it hits", "Pick your move", "Cleared"];
const MAIN = ["Next", "Next", "Play this move", "Go: make it happen"];

export function ChanceRing({ chance, size = 64, label }: { chance: number | null; size?: number; label?: string }) {
  const pct = chance == null ? null : Math.round(chance * 100);
  const r = size / 2 - 5, c = 2 * Math.PI * r;
  const color = pct == null ? "#64748b" : pct >= 90 ? "#34D399" : pct >= 60 ? "#FBBF24" : "#F87171";
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label ?? (pct == null ? "Chance not known yet" : `${pct}% chance every order is on time`)} data-chance={pct ?? ""}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#23365A" strokeWidth={6} />
      {pct != null ? <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={6} strokeDasharray={`${(c * pct) / 100} ${c}`} strokeLinecap="round" transform={`rotate(-90 ${size / 2} ${size / 2})`} className="game-ring" /> : null}
      <text x="50%" y="52%" textAnchor="middle" dominantBaseline="middle" fontSize={size / 4} fontWeight={700} fill="#F1F5F9">{pct == null ? "?" : `${pct}%`}</text>
    </svg>
  );
}

const money = (n: number | null, cur: string) => (n == null ? "not known" : n <= 0 ? "no extra cost" : `${cur ? `${cur} ` : ""}${n.toLocaleString()} more`);

function MoveCard({ m, chosen, onChoose }: { m: any; chosen: boolean; onChoose: () => void }) {
  return (
    <Card className={cn("flex flex-col gap-3", chosen && "border-accent")} data-move={m.preview_id}>
      <div className="flex items-start gap-3">
        <ChanceRing chance={m.chance} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2"><h3 className="font-heading text-lg font-semibold">{m.name}</h3>{m.tags.map((t: string) => <Badge key={t} tone={t === "Suggested" ? "good" : "neutral"}>{t}</Badge>)}</div>
          <p className="text-sm text-muted">{m.line}</p>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-2 text-sm">
        <div><dt className="text-muted">Orders still late</dt><dd className="font-semibold">{m.orders_late ?? "not known"}</dd></div>
        <div><dt className="text-muted">Extra cost</dt><dd className="font-semibold">{money(m.extra_cost, m.currency)}</dd></div>
        <div className="col-span-2"><dt className="text-muted">Who must agree</dt><dd>{m.must_agree.join("; ")}</dd></div>
      </dl>
      <p className="text-xs text-muted">{m.simulated ? `${m.simulated.on_time_runs} of ${m.simulated.runs} simulated runs had every order on time.` : m.chance_from === "scorecard" ? "Chance from the plan preview's own count of orders on time." : m.ready ? "" : "This move is still being worked out."}</p>
      <Button variant={chosen ? "primary" : "secondary"} size="large" disabled={!m.ready} onClick={onChoose} aria-pressed={chosen} data-choose={m.preview_id}>{chosen ? "Chosen" : "Choose this move"}</Button>
    </Card>
  );
}

export function EventPage() {
  const { alertId } = useParams();
  const layout = useLayout();
  const [ev, setEv] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  const [step, setStep] = React.useState(0);
  const [chosen, setChosen] = React.useState<number | null>(null);
  const [numbers, setNumbers] = React.useState(false);
  const [tellSales, setTellSales] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState<any>(null);
  const [notice, setNotice] = React.useState("");

  const load = React.useCallback(async () => {
    try { const e = await gameEvents.get(alertId); setEv(e); setError(""); setChosen((c) => c ?? e.pick?.preview_id ?? null); return e; } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); return null; }
  }, [alertId]);
  React.useEffect(() => { void load(); }, [load]);
  // while the moves are played forward, look again every few seconds
  React.useEffect(() => {
    if (ev?.simulation?.state !== "running") return undefined;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [ev?.simulation?.state, load]);

  if (error && !ev) return <div className="mx-auto max-w-5xl p-2"><p role="alert" className="text-danger">{error}</p><Link to="/quests">{WORDS.quests}</Link></div>;
  if (!ev) return <p className="text-muted" role="status">{WORDS.loading}</p>;
  const move = ev.moves.find((m: any) => m.preview_id === chosen) ?? null;

  const play = async () => {
    setNotice("");
    try { await gameEvents.play(ev.id); setNotice("Playing every move 30 days forward…"); await load(); } catch (e: any) { setNotice(e?.message ?? "The moves could not be played forward."); }
  };
  const go = async () => {
    if (!move) return;
    setBusy(true); setNotice("");
    try { const r = await gameEvents.go(ev.id, { preview_id: move.preview_id, tell_sales: tellSales }); setDone(r); await load(); } catch (e: any) { setNotice(e?.message ?? "That could not be done."); } finally { setBusy(false); }
  };
  const next = () => { if (step < 3) setStep(step + 1); else void go(); };

  const helper = (
    <div className="flex items-start gap-3">
      <Helper color={ev.helper.color} name={ev.helper.name} size={56} />
      <blockquote className="flex-1 rounded-ui border border-border bg-surface-2 p-3"><span className="text-sm font-semibold text-muted">{ev.helper.name} at the {ev.helper.place_name}</span><p className="mt-1">“{ev.story.says}”</p></blockquote>
    </div>
  );

  // Phone: the event as one card with the suggested move and Yes; other moves behind "Other moves" (D20's quick decisions use the same)
  if (layout === "phone" && !done) {
    const pick = ev.moves.find((m: any) => m.preview_id === ev.pick?.preview_id) ?? null;
    return (
      <div className="flex flex-col gap-3 rounded-ui p-1" style={{ background: "var(--ui-event, transparent)" }} data-event-phone>
        <h1 className="font-heading text-2xl font-semibold">{ev.title}</h1>
        <p className="text-muted">{ev.goal} · <span className="font-bold text-gold">+{ev.reward}</span></p>
        {helper}
        {pick ? <MoveCard m={pick} chosen onChoose={() => setChosen(pick.preview_id)} /> : <p className="text-muted">No move is ready yet.</p>}
        {ev.pick ? <p className="text-sm">{ev.pick.reason}</p> : null}
        {pick ? <Button size="large" disabled={busy} onClick={() => { setChosen(pick.preview_id); void go(); }} data-phone-yes>{ev.may_commit ? "Yes, make it happen" : "Yes, send it for approval"}</Button> : null}
        <details><summary className="cursor-pointer font-semibold">Other moves</summary><div className="mt-2 flex flex-col gap-2">{ev.moves.filter((m: any) => m.preview_id !== pick?.preview_id).map((m: any) => <MoveCard key={m.preview_id} m={m} chosen={m.preview_id === chosen} onChoose={() => setChosen(m.preview_id)} />)}</div></details>
        {notice ? <p role="status">{notice}</p> : null}
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 rounded-ui p-4" style={{ background: "var(--ui-event, transparent)" }} data-event={ev.id}>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-heading text-3xl font-semibold">{ev.title}</h1>
          <p className="text-muted">{ev.goal}{ev.due_at ? ` · due ${String(ev.due_at).slice(0, 10)}` : ""}</p>
        </div>
        <span className="text-lg font-bold text-gold" aria-label={`Reward: ${ev.reward} points`}>+{ev.reward}</span>
      </header>
      {ev.status !== "open" && !done ? <p role="status" className="rounded-ui border border-ok p-3">This event is over: the alert is {ev.status}.</p> : null}

      <ol className="flex flex-wrap gap-2" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li key={s}>
            <button type="button" onClick={() => setStep(i)} aria-current={step === i ? "step" : undefined} aria-label={`Step ${i + 1}: ${s}${i < step ? ", done" : ""}`} className={cn("flex min-h-11 items-center gap-2 rounded-full border px-4 font-semibold", step === i ? "border-accent bg-accent text-accent-foreground" : "border-border")} data-step={i}>
              <span aria-hidden>{i < step ? "✓" : i + 1}</span><span>{s}</span>
            </button>
          </li>
        ))}
      </ol>

      {step === 0 ? (
        <section className="flex flex-col gap-4" aria-label={STEPS[0]}>
          {helper}
          <div className="grid gap-3 sm:grid-cols-3">
            {ev.story.facts.map((f: any) => (
              <Card key={f.key} className="flex flex-col gap-1" data-fact={f.key}>
                <span className="text-sm text-muted">{f.label}</span>
                {f.link ? <Link to={f.link} className="font-semibold underline">{f.value}</Link> : <span className="font-semibold">{f.value}</span>}
              </Card>
            ))}
          </div>
        </section>
      ) : null}

      {step === 1 ? (
        <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label={STEPS[1]}>
          {ev.hits.map((h: any) => (
            <Card key={`${h.kind}:${h.ref}`} className="flex flex-col gap-1" data-hit={h.ref}>
              <span className="text-sm text-muted">{h.kind === "customer_order" ? "Customer order" : "Work order"}</span>
              <Link to={h.link} className="text-lg font-semibold underline">{h.ref}</Link>
              {h.customer ? <span>{h.customer}{h.quantity != null ? ` · ${h.quantity}` : ""}</span> : null}
              {h.due ? <span className="text-sm text-muted">Due {h.due}</span> : null}
              <Badge tone={h.days_late ? "alert" : "neutral"}>{h.days_late ? `${h.days_late} day${h.days_late === 1 ? "" : "s"} late without a fix` : "Late without a fix"}</Badge>
            </Card>
          ))}
        </section>
      ) : null}

      {step === 2 ? (
        <section className="flex flex-col gap-4" aria-label={STEPS[2]}>
          {ev.pick ? <p className="rounded-ui border border-border bg-surface-2 p-3" data-pick-reason><b>{ev.helper.name} suggests:</b> {ev.pick.reason}</p> : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={play} disabled={ev.simulation.state === "running"} data-play>{ev.simulation.state === "running" ? "Playing 30 days forward…" : "Play 30 days forward"}</Button>
            <Button variant="ghost" onClick={() => setNumbers(!numbers)} aria-expanded={numbers}>Show the numbers</Button>
            <Button asChild variant="ghost"><Link to={`/planning/previews?alert=${ev.id}`}>Make another move</Link></Button>
            {ev.simulation.state === "running" ? <span role="status" className="text-sm text-muted">Simulating {ev.simulation.runs} runs of each move…</span> : null}
            {ev.simulation.state === "failed" ? <span role="alert" className="text-sm text-danger">{ev.simulation.message}</span> : null}
          </div>
          {notice ? <p role="status">{notice}</p> : null}
          {numbers ? (
            <div className="overflow-auto rounded-ui border border-border" data-numbers>
              <table className="w-full text-left text-sm">
                <thead><tr><th className="p-2"></th>{ev.moves.map((m: any) => <th key={m.preview_id} className="p-2">{m.name}</th>)}</tr></thead>
                <tbody>
                  <tr><th className="p-2">On time in runs</th>{ev.moves.map((m: any) => <td key={m.preview_id} className="p-2">{m.simulated ? `${m.simulated.on_time_runs} of ${m.simulated.runs}` : m.chance != null ? `${Math.round(m.chance * 100)}% (preview)` : "—"}</td>)}</tr>
                  <tr><th className="p-2">Orders late</th>{ev.moves.map((m: any) => <td key={m.preview_id} className="p-2">{m.orders_late ?? "—"}</td>)}</tr>
                  <tr><th className="p-2">Extra cost</th>{ev.moves.map((m: any) => <td key={m.preview_id} className="p-2">{money(m.extra_cost, m.currency)}</td>)}</tr>
                  <tr><th className="p-2">Who must agree</th>{ev.moves.map((m: any) => <td key={m.preview_id} className="p-2">{m.must_agree.join("; ")}</td>)}</tr>
                </tbody>
              </table>
              <p className="p-2"><Link className="underline" to={`/planning/previews?compare=${ev.moves.map((m: any) => m.preview_id).join(",")}`}>Compare them in Plan previews</Link></p>
            </div>
          ) : null}
          <div className="grid gap-3 md:grid-cols-2">{ev.moves.map((m: any) => <MoveCard key={m.preview_id} m={m} chosen={m.preview_id === chosen} onChoose={() => setChosen(m.preview_id)} />)}</div>
          {!ev.moves.length ? <p className="text-muted">No move is ready yet. Make one in Plan previews.</p> : null}
        </section>
      ) : null}

      {step === 3 ? (
        <section className="flex flex-col gap-3" aria-label={STEPS[3]}>
          {done ? (
            <Card className="flex flex-col gap-2" data-cleared>
              <h2 className="font-heading text-2xl font-semibold">{done.committed ? `${ev.name} cleared` : "Sent for approval"}</h2>
              <p>{done.message}</p>
              {done.committed ? <p className="font-bold text-gold">+{ev.reward} points for the team</p> : null}
              <Link to="/" className="underline">Back to the factory</Link>
            </Card>
          ) : move ? (
            <>
              <h2 className="font-heading text-xl font-semibold">When you say go</h2>
              <ul className="flex flex-col gap-2">
                <li><label className="flex items-center gap-2"><input type="checkbox" checked disabled /> Commit “{move.name}” as the plan (the purchase requests and work orders follow as they always do)</label></li>
                <li><label className="flex items-center gap-2"><input type="checkbox" checked={tellSales} onChange={(e) => setTellSales(e.target.checked)} data-tell-sales /> Tell Sales the plan changed for these customer orders</label></li>
              </ul>
              {!ev.may_commit ? <p className="rounded-ui border border-warn p-3" data-not-owner>{WORDS.onlyPlanningHead}. Go sends the move to {ev.plan_owners[0]?.name ?? "the planning head"} for approval.</p> : null}
              {notice ? <p role="alert" className="text-danger">{notice}</p> : null}
            </>
          ) : <p className="text-muted">Pick a move first.</p>}
        </section>
      ) : null}

      {!done ? (
        <div className="flex justify-between gap-2 border-t border-border pt-3">
          <Button variant="ghost" size="large" disabled={step === 0} onClick={() => setStep(step - 1)}>Back</Button>
          <Button size="large" disabled={busy || (step >= 2 && !move)} onClick={next} data-main>{step === 3 && !ev.may_commit ? `Send to ${ev.plan_owners[0]?.name ?? "the planning head"}` : MAIN[step]}</Button>
        </div>
      ) : null}
      <p className="text-sm text-muted">{HELPER_LINE}</p>
    </div>
  );
}
export default EventPage;
