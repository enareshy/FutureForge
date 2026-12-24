// The dock (D6): pick or scan the purchase order, see ordered, delivered, on the way and invoiced side by side with the price and quantity checks, receive what arrived, and
// decide each lot that needs inspection: accept, accept with a deviation, or reject (a rejection raises the supplier non-conformance and the return). Large buttons for a tablet.
import * as React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { procurement } from "../api.js";
import { useLive } from "../live/useLive.ts";
import { Badge, Button, Card, Field, Input, Page, count, useLayout } from "../ui/index.ts";

const LOT_WORDS: Record<string, string> = { QUARANTINED: "held for inspection", AVAILABLE: "in stock", BLOCKED: "blocked" };

function LotRow({ lot, touch, onDecide }: { lot: any; touch: boolean; onDecide: (id: number, body: any) => Promise<void> }) {
  const [reason, setReason] = React.useState("");
  const [open, setOpen] = React.useState<"" | "REJECT" | "ACCEPT_WITH_DEVIATION">("");
  const size = touch ? "large" : "default";
  const pending = lot.inspection_status === "PENDING";
  return (
    <li className="flex flex-col gap-2 rounded-ui border border-border p-3" data-lot={lot.lot_number}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">Lot {lot.lot_number} · {lot.quantity}</span>
        <Badge tone={lot.lot_status === "AVAILABLE" ? "good" : "attention"}>{LOT_WORDS[lot.lot_status] ?? String(lot.lot_status).toLowerCase()}</Badge>
        {lot.inspection_status && !pending ? <Badge tone={/REJECT/.test(lot.inspection_status) ? "alert" : "good"}>{String(lot.inspection_status).replace(/_/g, " ").toLowerCase()}</Badge> : null}
      </div>
      {pending ? (
        <>
          <div className="flex flex-wrap gap-2">
            <Button size={size} onClick={() => onDecide(lot.inspection_id, { decision: "ACCEPT" })} data-decide="accept">Accept</Button>
            <Button size={size} variant="secondary" onClick={() => setOpen(open === "ACCEPT_WITH_DEVIATION" ? "" : "ACCEPT_WITH_DEVIATION")} data-decide="deviation">Accept with deviation</Button>
            <Button size={size} variant="danger" onClick={() => setOpen(open === "REJECT" ? "" : "REJECT")} data-decide="reject">Reject</Button>
          </div>
          {open ? (
            <div className="flex flex-wrap items-end gap-2">
              <Field label={open === "REJECT" ? "Why is it rejected?" : "What is the deviation?"} className="min-w-64 flex-1"><Input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
              <Button size={size} variant={open === "REJECT" ? "danger" : "primary"} disabled={reason.trim().length < 3} onClick={() => onDecide(lot.inspection_id, { decision: open, reason })} data-confirm={open}>{open === "REJECT" ? "Reject this lot" : "Accept with this deviation"}</Button>
            </div>
          ) : null}
        </>
      ) : null}
    </li>
  );
}

function Line({ line, order, touch, reload }: { line: any; order: string; touch: boolean; reload: () => Promise<void> }) {
  const [quantity, setQuantity] = React.useState("");
  const [lotNumber, setLotNumber] = React.useState("");
  const [location, setLocation] = React.useState("STORES");
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const size = touch ? "large" : "default";
  const left = Math.max(0, line.ordered - line.delivered);
  const receive = async () => {
    setBusy(true); setMessage("");
    try {
      const r = await procurement.receiveLine(order, { line: line.line_no, quantity: Number(quantity), lot_number: lotNumber || undefined, location });
      setMessage([...(r.receipt_warnings ?? []), r.inspection_id ? "Held for inspection." : "In stock."].join(" "));
      setQuantity(""); setLotNumber("");
      await reload();
    } catch (e: any) { setMessage(e?.message ?? "That could not be received."); } finally { setBusy(false); }
  };
  const decide = async (id: number, body: any) => {
    try {
      const r = await procurement.decideLot(id, body);
      setMessage(r.return ? `Rejected. Return ${r.return} made and the supplier non-conformance raised.` : body.decision === "REJECT" ? (r.return_note || "Rejected.") : "Accepted: it is in stock.");
      await reload();
    } catch (e: any) { setMessage(e?.message ?? "That could not be decided."); }
  };
  return (
    <Card className="flex flex-col gap-3" data-line={line.line_no}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xl font-semibold">{line.item_name || line.item}</h3>
        <span className="text-muted">{line.item} · line {line.line_no}</span>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[["Ordered", line.ordered], ["Delivered", line.delivered], ["On the way", line.in_transit], ["Invoiced", line.invoiced]].map(([k, v]) => (
          <div key={String(k)}><dt className="text-sm text-muted">{k}</dt><dd className="text-2xl font-bold" data-figure={String(k).toLowerCase().replace(/ /g, "-")}>{v as number}</dd></div>
        ))}
      </dl>
      {line.in_transit_expected ? <p className="text-muted">On the way{line.carrier ? ` with ${line.carrier}` : ""}, expected {line.in_transit_expected}.</p> : null}
      {line.price_diff_percent !== null ? <p className="text-muted">Invoice price is {line.price_diff_percent}% from the order (limit {line.tolerance.price_percent}%).</p> : null}
      {line.flags.length ? <ul role="alert" className="flex flex-col gap-1">{line.flags.map((f: any, i: number) => <li key={i} className="flex items-start gap-2" data-flag={f.kind}><Badge tone="alert">Check</Badge><span>{f.text}</span></li>)}</ul> : <p className="font-semibold text-ok">Matches: quantity and price are within your limits.</p>}
      {left > 0 && line.item ? (
        <div className="flex flex-wrap items-end gap-2">
          <Field label={`Quantity received (${left} left)`} className="w-40"><Input inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} /></Field>
          <Field label="Lot number" className="w-44"><Input value={lotNumber} onChange={(e) => setLotNumber(e.target.value)} placeholder="optional" /></Field>
          <Field label="Put away in" className="w-36"><Input value={location} onChange={(e) => setLocation(e.target.value)} /></Field>
          <Button size={size} disabled={busy || !(Number(quantity) > 0)} onClick={receive} data-receive>Receive</Button>
        </div>
      ) : null}
      {line.lots.length ? <ul className="flex flex-col gap-2">{line.lots.map((l: any) => <LotRow key={l.receipt_id} lot={l} touch={touch} onDecide={decide} />)}</ul> : null}
      {message ? <p role="status" className="font-semibold">{message}</p> : null}
    </Card>
  );
}

/** Orders whose next delivery is due by today + 7 days, overdue ones included: the same rule as the home card "Deliveries due this week". */
export function dueThisWeek<T extends { next_date?: string | null }>(items: T[], today = new Date().toISOString().slice(0, 10)): T[] {
  const end = new Date(`${today}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 7);
  const last = end.toISOString().slice(0, 10);
  return items.filter((o) => o.next_date && String(o.next_date).slice(0, 10) <= last);
}

/** What only the full receiving page has (D14): returns to the vendor, receipts outside the limits, inspection plans and limits. Its page keeps its address. */
const DETAILS: Array<[string, string, string]> = [
  ["returns", "Returns to the vendor", "Goods sent back and the credit expected for them."],
  ["review", "Receipts outside your limits", "More or fewer than ordered, for the buyer to look at."],
  ["inspect", "All lots to inspect", "Every lot held for inspection, with its plan and results."],
  ["setup", "Inspection plans and limits", "What is checked, how much is sampled, and the receiving limits."],
];

/** /procurement/dock (D20): the dock challenge when the game look is on, the classic receiving screen otherwise (and behind Show the details). */
export function Dock() {
  const [classic, setClassic] = React.useState(() => typeof document === "undefined" || document.documentElement.getAttribute("data-theme") !== "game" || new URLSearchParams(window.location.search).get("classic") === "1");
  if (!classic) return <React.Suspense fallback={null}><DockChallengeLazy onClassic={() => setClassic(true)} /></React.Suspense>;
  return <DockClassic />;
}
const DockChallengeLazy = React.lazy(() => import("../game/DockChallenge.tsx").then((m) => ({ default: m.DockChallenge })));

function DockClassic() {
  const layout = useLayout();
  const touch = layout !== "laptop";
  const [params, setParams] = useSearchParams();
  const dueWeek = params.get("due") === "week";
  const showInspect = params.get("show") === "inspect";
  const [pending, setPending] = React.useState<any[] | null>(null);
  const [list, setList] = React.useState<any[]>([]);
  const [ref, setRef] = React.useState("");
  const [view, setView] = React.useState<any>(null);
  const [error, setError] = React.useState("");

  const loadList = React.useCallback(async () => { try { setList((await procurement.dock()).items ?? []); } catch (e: any) { setError(e?.message ?? "The orders could not be loaded."); } }, []);
  const open = React.useCallback(async (number: string) => {
    if (!number.trim()) return;
    try { setView(await procurement.dockOrder(number.trim().toUpperCase())); setRef(number.trim().toUpperCase()); setError(""); } catch (e: any) { setView(null); setError(e?.message ?? "That order could not be opened."); }
  }, []);
  React.useEffect(() => { void loadList(); }, [loadList]);
  const loadPending = React.useCallback(async () => { try { setPending((await procurement.inspections("?status=PENDING")).items ?? []); } catch { setPending([]); } }, []);
  React.useEffect(() => { if (showInspect) void loadPending(); }, [showInspect, loadPending]);
  const shown = dueWeek ? dueThisWeek(list) : list;
  const clearFilter = (key: string) => { const next = new URLSearchParams(params); next.delete(key); setParams(next, { replace: true }); };
  useLive("stock.received", () => { void loadList(); if (ref) void open(ref); });
  const reload = async () => { await open(ref); await loadList(); if (showInspect) await loadPending(); };

  return (
    <Page title="Receiving">
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void open(ref); }}>
        <Field label="Scan or type the order number" className="min-w-64 flex-1"><Input autoFocus value={ref} onChange={(e) => setRef(e.target.value)} placeholder="PO-000123" /></Field>
        <Button type="submit" size={touch ? "large" : "default"} data-open>Open</Button>
      </form>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {!view && showInspect ? (
        <Card className="flex flex-col gap-2" data-section="inspect">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xl font-semibold">Waiting for inspection{pending ? ` (${pending.length})` : ""}</h2>
            <Button variant="ghost" onClick={() => clearFilter("show")}>Hide</Button>
          </div>
          {pending === null ? <p className="text-muted">Loading…</p> : !pending.length ? <p className="text-muted">No lot is waiting for inspection.</p> : (
            <ul className="flex flex-col gap-2">
              {pending.map((x) => (
                <li key={x.id}>
                  <Button variant="secondary" size={touch ? "large" : "default"} className="w-full justify-between" onClick={() => void open(x.order)} data-inspection={x.id}>
                    <span>{x.order} · {x.item} · lot {x.lot_number}</span>
                    <span className="text-muted">{x.quantity}</span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : null}
      {!view ? (
        <Card className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xl font-semibold">{dueWeek ? `Due this week (${shown.length})` : "Expected"}</h2>
            {dueWeek ? <Button variant="ghost" onClick={() => clearFilter("due")}>Show everything expected</Button> : null}
          </div>
          {!shown.length ? <p className="text-muted">{dueWeek ? "Nothing is due this week." : "Nothing is expected."}</p> : (
            <ul className="flex flex-col gap-2">
              {shown.map((o) => (
                <li key={o.order}>
                  <Button variant="secondary" size={touch ? "large" : "default"} className="w-full justify-between" onClick={() => void open(o.order)} data-order={o.order}>
                    <span>{o.order} · {o.vendor_name || o.vendor}</span>
                    <span className="flex items-center gap-2">{o.in_transit ? <Badge tone="good">on the way</Badge> : null}<span className="text-muted">{o.next_date}</span></span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-2xl font-semibold">{view.order} · {view.vendor}</h2>
            <div className="flex items-center gap-2"><Badge tone={view.matched ? "good" : "alert"}>{view.matched ? "matches" : `${count(view.flags, "thing")} to check`}</Badge><Button variant="ghost" onClick={() => { setView(null); void loadList(); }}>Other orders</Button></div>
          </div>
          {view.lines.map((l: any) => <Line key={l.line_no} line={l} order={view.order} touch={touch} reload={reload} />)}
        </>
      )}
      <details className="rounded-ui border border-border p-4" data-section="details">
        <summary className="cursor-pointer text-base font-semibold">Show the details</summary>
        <ul className="mt-3 grid gap-2 sm:grid-cols-2">
          {DETAILS.map(([tab, label, hint]) => (
            <li key={tab}>
              <Link to={`/procurement/receiving?tab=${tab}`} className="block rounded-ui border border-border p-3 no-underline hover:border-accent" data-detail={tab}>
                <span className="block font-semibold text-foreground">{label}</span>
                <span className="block text-sm text-muted">{hint}</span>
              </Link>
            </li>
          ))}
        </ul>
      </details>
    </Page>
  );
}
export default Dock;
