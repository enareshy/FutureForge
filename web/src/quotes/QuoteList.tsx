// The quote list (D3): every quote with its status, value and delivery date; a tap opens it, one button starts a new one.
import * as React from "react";
import { Link } from "react-router-dom";
import { sales as salesApi } from "../api.js";
import { Badge, Button, Card, Input, Page, Select, WORDS, cn, count, useLayout } from "../ui/index.ts";

const tone = (s: string) => (s === "Approved" || s === "Won" ? "good" : s === "Rejected" || s === "Lost" ? "alert" : s === "Sent" ? "attention" : "neutral");
const STATUSES = ["Draft", "Sent", "Approved", "Rejected", "Won", "Lost"];

export function QuoteList() {
  const layout = useLayout();
  const touch = layout !== "laptop";
  const [status, setStatus] = React.useState("");
  const [q, setQ] = React.useState("");
  const [rows, setRows] = React.useState<any[] | null>(null);
  const [error, setError] = React.useState("");

  React.useEffect(() => {
    let live = true;
    const t = setTimeout(async () => {
      try {
        const r = await salesApi.list({ status: status.toUpperCase(), q });
        if (live) { setRows(r.items); setError(""); }
      } catch (e: any) {
        if (live) setError(e?.message ?? WORDS.couldNotLoad);
      }
    }, q ? 250 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [status, q]);

  return (
    <Page title={WORDS.quotes} actions={<Button asChild size={touch ? "large" : "default"}><Link to="/quotes/new">{WORDS.newQuote}</Link></Button>}>
      <div className={cn("grid gap-3", layout === "phone" ? "grid-cols-1" : "grid-cols-[1fr_14rem]")}>
        <Input aria-label="Search quotes" placeholder="Search by number or customer" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All quotes</option>
          {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
        </Select>
      </div>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {rows === null && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
      {rows && rows.length === 0 ? <p className="text-muted">No quotes yet. Start one with “{WORDS.newQuote}”.</p> : null}
      <div className="flex flex-col gap-3">
        {(rows ?? []).map((r) => (
          <Link key={r.number} to={`/quotes/${r.number}`} className="no-underline" data-quote={r.number}>
            <Card className={cn("flex flex-wrap items-center justify-between gap-3 hover:border-accent", touch && "min-h-20")}>
              <div>
                <div className="text-lg font-semibold">{r.number} · {r.customer}</div>
                <div className="text-sm text-muted">{count(r.lines.length, "line")}{r.promise_date ? ` · ${WORDS.deliveryDate} ${r.promise_date}` : ""}</div>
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
