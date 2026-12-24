// The dock challenge (D20): a truck at the dock as a short challenge for a tablet. A crate per purchase order line; three steps per crate: Count (a big
// number with large − and + buttons, the lot from the label, and one line comparing the count to what was expected), Check (only when the lot is held
// for inspection: All good, Not sure: ask Iris, Something is wrong), Put away (the location, large, on a small stores map), then the crate is cleared.
// Every step is the Dock's own call (receive a line, decide a lot), so tolerances, inspection plans and the return to the supplier are unchanged.
// Without a network, receipts are kept on the device and sent in order when it is back.
import * as React from "react";
import { procurement, mes, gameDock } from "../api.js";
import { useLive } from "../live/useLive.ts";
import { Badge, Button, Card, Field, Input, WORDS, cn } from "../ui/index.ts";
import { Helper } from "./Helper.tsx";

const QUEUE_KEY = "ff.dock.queue";
type Queued = { order: string; body: any; at: number };
const loadQueue = (): Queued[] => { try { return JSON.parse(window.localStorage.getItem(QUEUE_KEY) || "[]"); } catch { return []; } };
const saveQueue = (q: Queued[]) => { try { window.localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch { /* storage blocked */ } };
const isNetwork = (e: any) => !e?.status && (e instanceof TypeError || /network|fetch/i.test(String(e?.message ?? "")));

/** Receipts kept on the device, sent in the order they were made (the first that fails stops the rest, so the order stays right). */
export async function flushDockQueue(send: (order: string, body: any) => Promise<any> = procurement.receiveLine): Promise<{ sent: number; left: number }> {
  const q = loadQueue();
  let sent = 0;
  while (q.length) {
    try { await send(q[0].order, q[0].body); q.shift(); sent += 1; saveQueue(q); } catch { break; }
  }
  return { sent, left: q.length };
}

const BIG = "flex h-[100px] w-[100px] items-center justify-center rounded-ui border-2 border-border bg-surface-2 text-5xl font-bold";

function compareLine(count: number, expected: number) {
  if (count === expected) return "Matches what the supplier said.";
  if (count > expected) return "More than expected: the buyer will see it.";
  return "Fewer than expected: the planner will see the gap.";
}

function Crate({ line, order, helper, onCleared, locations }: { line: any; order: string; helper: { name: string; color: string }; onCleared: (minutes: number) => void; locations: any[] }) {
  const expected = Math.max(0, Number(line.in_transit || 0) || Number(line.ordered) - Number(line.delivered));
  const [step, setStep] = React.useState<"count" | "check" | "putaway" | "cleared">("count");
  const [count, setCount] = React.useState(expected);
  const [lot, setLot] = React.useState("");
  const [location] = React.useState("STORES");
  const [inspection, setInspection] = React.useState<number | null>(null);
  const [why, setWhy] = React.useState("");
  const [wrong, setWrong] = React.useState(false);
  const [note, setNote] = React.useState("");
  const [asking, setAsking] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const started = React.useRef(Date.now());

  const receive = async () => {
    setBusy(true); setMessage("");
    const body = { line: line.line_no, quantity: count, lot_number: lot || undefined, location };
    try {
      const r: any = await procurement.receiveLine(order, body);
      setMessage([...(r.receipt_warnings ?? [])].join(" "));
      if (r.inspection_id) { setInspection(Number(r.inspection_id)); setStep("check"); } else setStep("putaway");
    } catch (e: any) {
      if (isNetwork(e)) { saveQueue([...loadQueue(), { order, body, at: Date.now() }]); setMessage("No network: the count is kept on this device and sent when it is back."); setStep("putaway"); }
      else setMessage(e?.message ?? "That could not be received.");
    } finally { setBusy(false); }
  };
  const decide = async (decision: "ACCEPT" | "REJECT") => {
    if (!inspection) return;
    setBusy(true); setMessage("");
    try {
      const r: any = await procurement.decideLot(inspection, decision === "REJECT" ? { decision, reason: why } : { decision });
      setMessage(decision === "REJECT" ? (r.return ? `Rejected. Return ${r.return} made and the supplier non-conformance raised.` : "Rejected.") : "Accepted: it goes to stock.");
      setStep(decision === "REJECT" ? "cleared" : "putaway");
      if (decision === "REJECT") onCleared(Math.max(1, Math.round((Date.now() - started.current) / 60000)));
    } catch (e: any) { setMessage(e?.message ?? "That could not be decided."); } finally { setBusy(false); }
  };
  const ask = async () => {
    if (!inspection) return;
    setBusy(true); setMessage("");
    try { const r: any = await gameDock.askQuality(inspection, note); setMessage(`${helper.name === "Dex" ? "Iris" : "Quality"} will have a look: the lot stays held (${r.asked} asked).`); setStep("putaway"); } catch (e: any) { setMessage(e?.message ?? "Quality could not be asked."); } finally { setBusy(false); }
  };
  const done = () => { setStep("cleared"); onCleared(Math.max(1, Math.round((Date.now() - started.current) / 60000))); };

  const pills = ["count", ...(inspection ? ["check"] : []), "putaway"];
  return (
    <Card className="flex flex-col gap-4" data-crate={line.line_no} data-crate-step={step}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-heading text-xl font-semibold">{line.item_name || line.item} <span className="text-muted">· line {line.line_no}</span></h3>
        <ol className="flex gap-2" aria-label="Steps of this crate">
          {pills.map((p) => <li key={p}><Badge tone={step === p ? "attention" : pills.indexOf(p) < pills.indexOf(step) || step === "cleared" ? "good" : "neutral"}>{p === "count" ? "Count" : p === "check" ? "Check" : "Put away"}</Badge></li>)}
        </ol>
      </div>
      {step === "count" ? (
        <>
          <div className="flex items-center justify-center gap-6">
            <button type="button" className={BIG} aria-label="One less" onClick={() => setCount((c) => Math.max(0, c - 1))} data-minus>−</button>
            <output className="min-w-[160px] text-center text-7xl font-bold" aria-live="polite" data-count>{count}</output>
            <button type="button" className={BIG} aria-label="One more" onClick={() => setCount((c) => c + 1)} data-plus>+</button>
          </div>
          <p className="text-center text-muted">Expected {expected} · {compareLine(count, expected)}</p>
          <Field label="Lot number on the label"><Input value={lot} onChange={(e) => setLot(e.target.value)} placeholder="Scan or type" className="h-14 text-lg" /></Field>
          <Button size="large" className="min-h-[72px] text-xl" disabled={busy || count <= 0} onClick={receive} data-counted>Counted: {count}</Button>
        </>
      ) : null}
      {step === "check" ? (
        <div className="flex flex-col gap-3">
          <p>This lot is held for a check before it goes to stock.</p>
          <div className="grid gap-3 sm:grid-cols-3">
            <Button size="large" className="min-h-[72px] text-xl" disabled={busy} onClick={() => decide("ACCEPT")} data-all-good>All good</Button>
            <Button size="large" variant="secondary" className="min-h-[72px] text-xl" disabled={busy} onClick={() => { setWrong(false); setAsking(true); }} data-not-sure>Not sure: ask Iris</Button>
            <Button size="large" variant="danger" className="min-h-[72px] text-xl" disabled={busy} onClick={() => { setAsking(false); setWrong(true); }} data-wrong>Something is wrong</Button>
          </div>
          {asking ? (
            <div className="flex flex-wrap items-end gap-2">
              <Field label="What are you not sure about?" className="min-w-64 flex-1"><Input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
              <Button size="large" disabled={busy || note.trim().length < 3} onClick={ask} data-ask>Ask Iris</Button>
            </div>
          ) : null}
          {wrong ? (
            <div className="flex flex-wrap items-end gap-2">
              <Field label="What is wrong with it?" className="min-w-64 flex-1"><Input value={why} onChange={(e) => setWhy(e.target.value)} /></Field>
              <Button size="large" variant="danger" disabled={busy || why.trim().length < 3} onClick={() => decide("REJECT")} data-reject>Reject this lot</Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {step === "putaway" ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted">Put it away in</p>
          <p className="font-heading text-5xl font-semibold" data-putaway-target>{location}</p>
          {locations.length ? (
            <ul className="grid grid-cols-4 gap-2 sm:grid-cols-6" aria-label="Stores">
              {locations.slice(0, 24).map((l: any) => (
                <li key={l.id ?? l.code} className={cn("rounded-ui border p-2 text-center text-sm", l.code === location ? "border-gold bg-gold font-bold text-[#0B1426]" : "border-border")} data-location={l.code}>{l.code}</li>
              ))}
            </ul>
          ) : null}
          <Button size="large" className="min-h-[72px] text-xl" onClick={done} data-put-away>Done: put away</Button>
        </div>
      ) : null}
      {step === "cleared" ? <p className="text-lg font-semibold text-ok" data-crate-cleared>Crate cleared.</p> : null}
      {message ? <p role="status" className="font-semibold">{message}</p> : null}
    </Card>
  );
}

export function DockChallenge({ onClassic }: { onClassic?: () => void }) {
  const [list, setList] = React.useState<any[] | null>(null);
  const [view, setView] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  const [cleared, setCleared] = React.useState<Record<number, number>>({});
  const [locations, setLocations] = React.useState<any[]>([]);
  const [queued, setQueued] = React.useState(() => loadQueue().length);
  const helper = { name: "Dex", color: "#FB923C" };
  const loadList = React.useCallback(async () => { try { setList((await procurement.dock()).items ?? []); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); } }, []);
  React.useEffect(() => { void loadList(); Promise.resolve().then(() => mes.locations()).then((r: any) => setLocations(r?.items ?? r ?? [])).catch(() => setLocations([])); }, [loadList]);
  useLive("stock.received", () => void loadList());
  React.useEffect(() => {
    const back = () => { void flushDockQueue().then((r) => setQueued(r.left)); };
    window.addEventListener("online", back);
    return () => window.removeEventListener("online", back);
  }, []);
  const open = async (order: string) => { try { setView(await procurement.dockOrder(order)); setCleared({}); setError(""); } catch (e: any) { setError(e?.message ?? "That truck could not be opened."); } };

  if (!view) {
    return (
      <div className="flex flex-col gap-4" data-dock-challenge>
        <div className="flex items-center gap-3"><Helper color={helper.color} name={helper.name} size={56} /><h1 className="font-heading text-3xl font-semibold">Dock challenge</h1></div>
        {queued ? <p role="status" className="rounded-ui border border-warn p-3">{queued} count{queued === 1 ? "" : "s"} saved on this device, sent when the network is back.</p> : null}
        {error ? <p role="alert" className="text-danger">{error}</p> : null}
        {list === null ? <p className="text-muted">{WORDS.loading}</p> : !list.length ? <p className="text-muted">No truck is expected.</p> : (
          <ul className="grid gap-3 md:grid-cols-2">
            {list.map((o) => (
              <li key={o.order}>
                <button type="button" onClick={() => void open(o.order)} className="flex min-h-[88px] w-full items-center justify-between gap-3 rounded-ui border border-border bg-surface px-5 text-left text-lg hover:border-accent" data-truck={o.order}>
                  <span><b>{o.vendor_name || o.vendor}</b><span className="block text-sm text-muted">{o.order} · {o.lines} crate{o.lines === 1 ? "" : "s"}</span></span>
                  {o.in_transit ? <Badge tone="good">on the way</Badge> : <span className="text-muted">{o.next_date}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        {onClassic ? <Button variant="ghost" className="self-start" onClick={onClassic}>{WORDS.showDetails}</Button> : null}
      </div>
    );
  }
  const crates = (view.lines ?? []).filter((l: any) => Number(l.ordered) - Number(l.delivered) > 0 || cleared[l.line_no]);
  const clearedCount = Object.keys(cleared).length;
  const stars = crates.length ? Math.round((clearedCount / crates.length) * 3) : 0;
  return (
    <div className="flex flex-col gap-4" data-dock-challenge={view.order}>
      <header className="flex flex-wrap items-center gap-3">
        <Helper color={helper.color} name={helper.name} size={56} />
        <div className="flex-1">
          <h1 className="font-heading text-2xl font-semibold">Dock challenge: truck from {view.vendor}</h1>
          <p>“{crates.length} crate{crates.length === 1 ? "" : "s"} on this truck. Clear them and the order road moves on.”</p>
        </div>
        <span className="text-2xl text-gold" aria-label={`${stars} of 3 stars`}>{"★".repeat(stars)}{"☆".repeat(3 - stars)}</span>
      </header>
      {clearedCount && clearedCount === crates.length ? <p role="status" className="rounded-ui border border-ok p-3 text-lg font-semibold" data-truck-done>Truck done: +{crates.length} for the dock team.</p> : null}
      <div className="flex flex-col gap-4">
        {crates.map((l: any) => cleared[l.line_no] ? (
          <Card key={l.line_no} data-crate={l.line_no} data-crate-step="cleared"><p className="font-semibold">{l.item_name || l.item}: crate cleared in {cleared[l.line_no]} min · <span className="text-gold">+1 for the dock team</span></p></Card>
        ) : (
          <Crate key={l.line_no} line={l} order={view.order} helper={helper} locations={locations} onCleared={(m) => setCleared((c) => ({ ...c, [l.line_no]: m }))} />
        ))}
      </div>
      <div className="flex gap-2"><Button variant="ghost" onClick={() => { setView(null); void loadList(); }}>Other trucks</Button>{onClassic ? <Button variant="ghost" onClick={onClassic}>{WORDS.showDetails}</Button> : null}</div>
    </div>
  );
}
export default DockChallenge;
