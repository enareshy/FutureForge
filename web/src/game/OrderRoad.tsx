// The order road (D19): one customer order as a road of seven stops through the places (Quote, Plan, Buy, Receive, Make, Test, Ship), with where it is
// now, what is stuck and why, the parts it has collected, and its story. Underneath it is the digital thread: Show the details lists the records, and the
// full thread view of the order is one link away. Read-only; the main fix opens the order's event (D18).
import * as React from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { orderRoad } from "../api.js";
import { useLive } from "../live/useLive.ts";
import { Badge, Button, Card, Field, Input, Page, WORDS, cn, useLayout } from "../ui/index.ts";
import { Helper } from "./Helper.tsx";
import { ChanceRing } from "./EventPage.tsx";
import "./game.css";
import { localStamp } from "../ui/time.ts";

const STOP_STYLE: Record<string, string> = {
  done: "border-ok bg-ok text-[#0B1426]",
  stuck: "border-danger bg-danger text-danger-foreground game-stuck",
  waiting: "border-warn bg-warn text-[#0B1426]",
  coming_up: "border-border bg-transparent text-foreground",
};
const ORDER_TONE: Record<string, "good" | "attention" | "alert"> = { on_time: "good", at_risk: "attention", late: "alert" };

export function OrderRoadPage() {
  const { ref = "" } = useParams();
  const navigate = useNavigate();
  const layout = useLayout();
  const [road, setRoad] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  const [selected, setSelected] = React.useState<string | null>(null);
  const [details, setDetails] = React.useState(false);
  const load = React.useCallback(async (fresh = false) => {
    try { const r = await orderRoad.get(ref, fresh); setRoad(r); setError(""); setSelected((s) => s ?? r.here); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); }
  }, [ref]);
  React.useEffect(() => { void load(); }, [load]);
  useLive("quest.changed", () => void load(true));

  if (error && !road) return <Page title="Order"><p role="alert" className="text-danger">{error}</p><Link to="/orders" className="underline">All orders</Link></Page>;
  if (!road) return <Page title="Order"><p className="text-muted">{WORDS.loading}</p></Page>;
  const o = road.order;
  const stop = road.stops.find((s: any) => s.key === selected) ?? road.stops[0];
  const hereIndex = road.stops.findIndex((s: any) => s.key === road.here);
  const filled = road.stops.length > 1 ? (Math.max(0, hereIndex) / (road.stops.length - 1)) * 100 : 0;
  const factoryLink = `/?place=${encodeURIComponent(road.factory.places[0] ?? "")}&order=${encodeURIComponent(o.number)}`;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5" data-order-road={o.number}>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-heading text-3xl font-semibold">{o.number}{o.customer ? ` · ${o.customer}` : ""}</h1>
          <p className="text-muted">{o.quantity} {o.item_name || o.item} · promised {o.promised}</p>
          <Badge tone={ORDER_TONE[o.state]} data-order-state>{o.state_word}{o.days_late ? `, ${o.days_late} day${o.days_late === 1 ? "" : "s"}` : ""}</Badge>
        </div>
        <div className="flex flex-wrap gap-2">
          {road.fix ? <Button asChild size="large" data-main-fix><Link to={road.fix.to}>{road.fix.label}</Link></Button> : null}
          <Button asChild variant="secondary" size="large" data-see-factory><Link to={factoryLink}>See it in the factory</Link></Button>
        </div>
      </header>

      <section aria-label="The road" className="rounded-ui border border-border bg-surface p-4">
        <div className="relative">
          <div aria-hidden className="absolute left-6 right-6 top-6 h-2 rounded-full bg-surface-2" />
          <div aria-hidden className="absolute left-6 top-6 h-2 rounded-full bg-ok" style={{ width: `calc((100% - 3rem) * ${filled / 100})` }} />
          <ol className={cn("relative flex justify-between gap-1", layout === "phone" && "overflow-x-auto pb-2")}>
            {road.stops.map((s: any) => (
              <li key={s.key} className="flex min-w-14 flex-col items-center gap-1">
                {s.key === road.here ? <span className="game-moving h-6 text-xs font-semibold text-gold" data-here>{o.number} is here</span> : <span aria-hidden className="h-6" />}
                <button type="button" onClick={() => setSelected(s.key)} aria-pressed={selected === s.key} aria-label={`${s.name}: ${s.state_word}`}
                  className={cn("flex h-12 w-12 items-center justify-center rounded-full border-2 font-bold", STOP_STYLE[s.state], selected === s.key && "ring-2 ring-accent ring-offset-2 ring-offset-[#0F1B33]")} data-stop={s.key} data-state={s.state}>
                  {s.state === "done" ? "✓" : s.state === "stuck" ? "!" : ""}
                </button>
                <span className="text-sm font-semibold">{s.name}</span>
                <span className="text-xs text-muted">{s.state_word}</span>
              </li>
            ))}
          </ol>
        </div>
        {stop ? (
          <Card className="mt-4 flex items-start gap-3" data-stop-card={stop.key}>
            <Helper color={stop.helper.color} name={stop.helper.name} size={52} />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-sm text-muted">{stop.helper.name} at the {stop.place.replace(/_/g, " ")}</span>
              <h2 className="font-heading text-xl font-semibold">{stop.name}: {stop.state_word}</h2>
              <p>“{stop.says}”</p>
              {stop.date ? <p className="text-sm text-muted">{stop.date_kind === "finished" ? "Finished" : "Due"} {stop.date}</p> : null}
              {stop.restricted ? <p className="text-sm text-muted">The records of this stop are not shared with you.</p> : null}
              {stop.action ? <Button asChild className="self-start"><Link to={stop.action.to}>{stop.action.label}</Link></Button> : null}
            </div>
          </Card>
        ) : null}
      </section>

      <section aria-label="Parts collected" className="flex flex-col gap-2">
        <h2 className="font-heading text-xl font-semibold">Parts collected</h2>
        {!road.parts.length ? <p className="text-muted">Nothing is collected for it yet.</p> : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {road.parts.map((p: any, i: number) => (
              <li key={`${p.part}:${i}`}>
                <Card className="flex items-center gap-3" data-part={p.part}>
                  <ChanceRing chance={p.share} size={52} label={`${p.part}: ${Math.round(p.share * 100)}% collected`} />
                  <div className="min-w-0"><div className="font-semibold">{p.part}</div><div className="text-sm text-muted">{p.status} · {p.covered_by}{p.ready_by ? `, ready ${p.ready_by}` : ""}</div></div>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="The story so far" className="flex flex-col gap-2">
        <h2 className="font-heading text-xl font-semibold">The story so far</h2>
        <ol className="flex flex-col gap-2">
          {road.story.map((line: any, i: number) => (
            <li key={i} className="flex items-start gap-3" data-story-line>
              <span aria-hidden className={cn("mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full", line.tone === "alert" ? "bg-danger" : line.tone === "ok" ? "bg-ok" : "bg-accent")} />
              <span className="flex-1">{line.link ? <Link to={line.link} className="underline">{line.text}</Link> : line.text}</span>
              <span className="text-sm text-muted">{localStamp(line.at ?? "")}</span>
            </li>
          ))}
        </ol>
        <p className="text-sm text-muted">Every line is a link in the digital thread of this order.</p>
      </section>

      <details open={details} onToggle={(e) => setDetails((e.target as HTMLDetailsElement).open)} className="rounded-ui border border-border p-4">
        <summary className="cursor-pointer font-semibold">{WORDS.showDetails}</summary>
        <table className="mt-3 w-full text-left text-sm" data-road-details>
          <thead><tr><th className="p-1">Part or step</th><th className="p-1">Needed</th><th className="p-1">Comes from</th><th className="p-1">Ready by</th><th className="p-1">Record</th></tr></thead>
          <tbody>
            {road.parts.map((p: any, i: number) => <tr key={`p${i}`}><td className="p-1">{p.part}</td><td className="p-1">{p.needed}</td><td className="p-1">{p.covered_by}</td><td className="p-1">{p.ready_by ?? ""}</td><td className="p-1">{p.ref ?? ""}</td></tr>)}
            {road.stops.flatMap((s: any) => s.records.map((r: any, i: number) => <tr key={`${s.key}${i}`}><td className="p-1">{s.name}</td><td className="p-1"></td><td className="p-1">{r.type.replace(/_/g, " ")}</td><td className="p-1">{r.status ?? ""}</td><td className="p-1">{r.link && r.ref ? <Link to={r.link} className="underline">{r.ref}</Link> : r.ref ?? "not shared"}</td></tr>))}
          </tbody>
        </table>
        <p className="mt-3"><Link to={`/digital-thread?object=${encodeURIComponent(o.number)}`} className="underline">The full digital thread of {o.number}</Link></p>
      </details>
      <div><Button variant="ghost" onClick={() => navigate("/orders")}>All orders</Button></div>
    </div>
  );
}

export function OrdersPage() {
  const [params, setParams] = useSearchParams();
  const [q, setQ] = React.useState(params.get("q") ?? "");
  const [data, setData] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  React.useEffect(() => { orderRoad.list(params.get("q") ?? "").then((d: any) => { setData(d); setError(""); }).catch((e: any) => setError(e?.message ?? WORDS.couldNotLoad)); }, [params]);
  return (
    <Page title="Orders">
      <form className="mb-4 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setParams(q ? { q } : {}); }}>
        <Field label="Order number or customer" className="min-w-64 flex-1"><Input value={q} onChange={(e) => setQ(e.target.value)} /></Field>
        <Button type="submit">Search</Button>
      </form>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {!data && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
      {data && !data.items.length ? <p className="text-muted">No customer order matches.</p> : null}
      <ul className="flex flex-col gap-2">
        {(data?.items ?? []).map((o: any) => (
          <li key={o.number}>
            <Link to={`/orders/${encodeURIComponent(o.number)}`} className="flex flex-wrap items-center justify-between gap-2 rounded-ui border border-border bg-surface p-3 no-underline hover:border-accent" data-order={o.number}>
              <span><b>{o.number}</b> · {o.customer} <span className="text-muted">· {o.quantity} {o.item} · due {o.due}</span></span>
              <Badge tone={ORDER_TONE[o.state]}>{o.state_word}</Badge>
            </Link>
          </li>
        ))}
      </ul>
    </Page>
  );
}
export default OrderRoadPage;
