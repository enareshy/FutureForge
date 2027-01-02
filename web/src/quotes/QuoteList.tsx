// The quote list (D3): every quote with its status, value and delivery date; a tap opens it, one button starts a new one.
import * as React from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { sales as salesApi } from "../api.js";
import { sentBackCounts, type SentBackCounts } from "./sentBack.ts";
import { Badge, Button, Card, Input, Page, SavedViews, WORDS, cn, count, useLayout } from "../ui/index.ts";

const tone = (s: string) => (s === "Approved" || s === "Won" ? "good" : s === "Rejected" || s === "Lost" ? "alert" : s === "Sent" ? "attention" : "neutral");
const STATUSES = ["Draft", "Sent", "Approved", "Rejected", "Won", "Lost"];
// the rejected quotes the signed-in person made, waiting for them to change and send again
export const MINE = "sent-back-to-me";

export function QuoteList() {
  const layout = useLayout();
  const touch = layout !== "laptop";
  // the tab is kept in the address (?view=…), so the Sales office, My work and the menu can open the list on "Sent back to me"
  const [params, setParams] = useSearchParams();
  const status = params.get("view") ?? "";
  const setStatus = (v: string) => setParams((cur) => { const next = new URLSearchParams(cur); if (v) next.set("view", v); else next.delete("view"); return next; }, { replace: true });
  const [q, setQ] = React.useState("");
  const [rows, setRows] = React.useState<any[] | null>(null);
  const [error, setError] = React.useState("");
  const [backCounts, setBackCounts] = React.useState<SentBackCounts>({ to_me: 0, waiting: null });
  const backCount = backCounts.to_me;
  // the Sales head: every quote sent back and still waiting for changes, counted on the Rejected tab
  const waiting = backCounts.waiting ?? 0;

  // how many of my quotes are sent back, for the tab: the page's one request, shared with the Sales menu; another tab asks again
  const location = useLocation();
  React.useEffect(() => {
    let live = true;
    sentBackCounts(status ? `${location.key}:${status}` : location.key).then((c) => { if (live) setBackCounts(c); }).catch(() => {});
    return () => { live = false; };
  }, [status, location.key]);

  React.useEffect(() => {
    let live = true;
    const t = setTimeout(async () => {
      try {
        const r = await salesApi.list(status === MINE ? { status: "", sent_back_to: "me", q } : { status: status.toUpperCase(), q });
        if (live) { setRows(r.items); setError(""); }
      } catch (e: any) {
        if (live) setError(e?.message ?? WORDS.couldNotLoad);
      }
    }, q ? 250 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [status, q]);

  return (
    <Page title={WORDS.quotes} subtitle="Price a configured product for a customer, send it, and record whether it was won." actions={<Button asChild size={touch ? "large" : "default"}><Link to="/quotes/new">{WORDS.newQuote}</Link></Button>}>
      <SavedViews label="Status" views={[{ key: "", label: "All quotes" }, { key: MINE, label: "Sent back to me", count: backCount, countLabel: count(backCount, "quote") }, ...STATUSES.map((s) => (s === "Rejected" ? { key: s, label: s, count: waiting, countLabel: `${waiting} waiting for changes` } : { key: s, label: s }))]} value={status} onChange={setStatus} />
      <Input type="search" aria-label="Search quotes" placeholder="Search by number or customer" value={q} onChange={(e) => setQ(e.target.value)} className={layout === "phone" ? "" : "max-w-md"} />
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {rows === null && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
      {rows && rows.length === 0 ? <p className="text-muted">{status === MINE ? "Nothing is sent back to you." : <>No quotes yet. Start one with “{WORDS.newQuote}”.</>}</p> : null}
      <div className="flex flex-col gap-3">
        {(rows ?? []).map((r) => (
          <Link key={r.number} to={`/quotes/${r.number}`} className="no-underline" data-quote={r.number}>
            <Card className={cn("flex flex-wrap items-center justify-between gap-3 hover:border-accent", touch && "min-h-20")}>
              <div>
                <div className="text-lg font-semibold">{r.number} · {r.customer}</div>
                <div className="text-sm text-muted">{count(r.lines.length, "line")}{r.promise_date ? ` · ${WORDS.deliveryDate} ${r.promise_date}` : ""}</div>
                {r.resent ? <div className="text-sm text-muted">Sent again by {r.resent.by ?? "its maker"}{r.resent.note ? `: ${r.resent.note}` : " after changes"}</div> : null}
                {r.sent_back ? <div className="text-sm text-danger">Rejected by {r.sent_back.by ?? "the approver"}: {r.sent_back.reason}{r.sent_back.to ? ` · with ${r.sent_back.to}` : ""}{r.sent_back.reminded ? ` · reminded ${r.sent_back.reminded.count} ${r.sent_back.reminded.count === 1 ? "time" : "times"}` : ""}</div> : null}
              </div>
              <div className="flex items-center gap-3">
                {r.needs_head_approval && ["Draft", "Sent"].includes(r.status) ? <Badge tone="attention">{WORDS.needsSalesHead}</Badge> : null}
                <Badge tone={tone(r.status)}>{r.status}</Badge>
                <div className="text-lg font-bold">{r.currency} {r.total_price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
              </div>
            </Card>
          </Link>
        ))}
      </div>
    </Page>
  );
}
