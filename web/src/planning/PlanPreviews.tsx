// Plan previews (D4): each preview is a way the plan could go, with a scorecard. Anyone can look and compare two side by side; only the planning head can turn one
// into the plan, and everybody else is told so in words rather than finding the button missing.
import * as React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { personas, planPreviews } from "../api.js";
import { Badge, Button, Card, Field, Page, Sheet, SheetClose, SheetContent, Textarea, WORDS, cn, count, useLayout } from "../ui/index.ts";
import { localStamp } from "../ui/time.ts";

const tone = (s: string) => (s === "Committed" ? "good" : s === "Preview" ? "attention" : "neutral");
const money = (n: number, currency: string) => `${currency ? `${currency} ` : ""}${Number(n ?? 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;

function Scorecard({ p }: { p: any }) {
  const c = p.scorecard ?? {};
  if (p.build_state === "running") return <p className="text-muted" data-building>Planning… the scorecard appears in a moment.</p>;
  if (p.build_state === "failed") return <p role="alert" className="text-danger">This preview could not be built: {p.build_error}</p>;
  return (
    <div className="flex flex-col gap-3">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
        <div><dt className="text-sm text-muted">Orders on time</dt><dd className="text-2xl font-bold" data-metric="on_time">{c.orders_on_time}</dd></div>
        <div><dt className="text-sm text-muted">Orders late</dt><dd className={cn("text-2xl font-bold", c.orders_late > 0 && "text-danger")} data-metric="late">{c.orders_late}</dd></div>
        <div><dt className="text-sm text-muted">Late days in total</dt><dd className="text-2xl font-bold" data-metric="late_days">{c.late_days_total}</dd></div>
        <div><dt className="text-sm text-muted">New purchase requisitions</dt><dd className="text-2xl font-bold" data-metric="requisitions">{c.new_purchase_orders}</dd></div>
        <div><dt className="text-sm text-muted">New work orders</dt><dd className="text-2xl font-bold" data-metric="work_orders">{c.new_work_orders}</dd></div>
        <div><dt className="text-sm text-muted">Stock value</dt><dd className="text-2xl font-bold">{money(c.stock_value, c.currency)}</dd></div>
      </dl>
      {(c.utilisation ?? []).length ? (
        <div>
          <div className="mb-1 text-sm font-semibold text-muted">Work centres, share of their time used</div>
          <ul className="flex flex-col gap-1">
            {(c.utilisation as any[]).map((u) => (
              <li key={u.code} className="flex items-center gap-3 text-sm" data-centre={u.code}>
                <span className="w-32 shrink-0 truncate">{u.name || u.code}</span>
                <span className="h-2 flex-1 overflow-hidden rounded bg-surface-2"><span className={cn("block h-full", u.overloaded ? "bg-danger" : "bg-accent")} style={{ width: `${Math.min(100, u.utilisation_percent ?? 0)}%` }} /></span>
                <span className={cn("w-14 text-right font-semibold", u.overloaded && "text-danger")}>{u.utilisation_percent === null ? "–" : `${u.utilisation_percent}%`}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function SideBySide({ data }: { data: any }) {
  const names = data.previews.map((p: any) => p.name);
  const best = (m: any) => {
    if (!m.better) return -1;
    const v = m.values as number[];
    if (v[0] === v[1]) return -1;
    return m.better === "higher" ? (v[0] > v[1] ? 0 : 1) : (v[0] < v[1] ? 0 : 1);
  };
  return (
    <Card className="overflow-x-auto" data-compare>
      <table className="w-full min-w-[28rem] text-left">
        <thead>
          <tr><th className="p-2" />{names.map((n: string, i: number) => <th key={i} className="p-2 text-base">{n}</th>)}</tr>
        </thead>
        <tbody>
          {data.metrics.map((m: any) => (
            <tr key={m.key} className="border-t border-border" data-row={m.key}>
              <td className="p-2 text-muted">{m.label}</td>
              {m.values.map((v: number, i: number) => <td key={i} className={cn("p-2 text-lg font-semibold", best(m) === i && "text-ok")}>{v.toLocaleString()}</td>)}
            </tr>
          ))}
          {data.centres.map((c: any) => (
            <tr key={c.code} className="border-t border-border" data-row={`centre-${c.code}`}>
              <td className="p-2 text-muted">{c.code} time used</td>
              {c.values.map((v: number | null, i: number) => <td key={i} className="p-2 text-lg font-semibold">{v === null ? "–" : `${v}%`}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function CommitDialog({ preview, open, onOpenChange, onDone }: { preview: any; open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [result, setResult] = React.useState<any>(null);
  const c = preview.scorecard ?? {};
  const send = async () => {
    if (busy) return; // one press at a time
    setBusy(true); setError("");
    try { setResult(await planPreviews.commit(preview.id, { reason })); onDone(); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); }
    setBusy(false);
  };
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent title={`${WORDS.commitPlan}: ${preview.name}`} className="inset-x-auto bottom-auto left-1/2 top-1/2 w-[min(34rem,94vw)] -translate-x-1/2 -translate-y-1/2 rounded-ui">
        {result ? (
          <div className="flex flex-col gap-3" data-committed>
            <p className="text-lg font-semibold">The plan is committed.</p>
            <p>{count(result.requisitions.length, "purchase requisition")} and {count(result.work_orders.length, "work order")} were created.</p>
            {result.replaced && (result.replaced.requisitions.length || result.replaced.work_orders.length) ? (
              <p data-replaced>From the plan before, {count(result.replaced.requisitions.length, "draft requisition")} and {count(result.replaced.work_orders.length, "draft work order")} were cancelled.</p>
            ) : null}
            {result.replaced?.kept?.length ? (
              <div data-kept><p>Kept from the plan before, because they have moved on:</p><ul className="list-disc pl-5 text-muted">{result.replaced.kept.map((k: any) => <li key={k.number}>{k.number}: {k.reason}</li>)}</ul></div>
            ) : null}
            {result.skipped.length ? <ul className="list-disc pl-5 text-danger">{result.skipped.map((s: any) => <li key={s.number}>{s.number}: {s.reason}</li>)}</ul> : null}
            <SheetClose asChild><Button size="large">Done</Button></SheetClose>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <p>This turns the preview into the plan. It will create <strong>{count(c.new_purchase_orders ?? 0, "purchase requisition")}</strong> and <strong>{count(c.new_work_orders ?? 0, "work order")}</strong>, and replace the plan you committed before.</p>
            <Field label="Why this one? (required, kept with the plan)"><Textarea value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
            {error ? <p role="alert" className="text-danger">{error}</p> : null}
            <div className="flex flex-wrap justify-end gap-2">
              <SheetClose asChild><Button variant="secondary" size="large">Cancel</Button></SheetClose>
              <Button size="large" disabled={busy || reason.trim().length < 3} onClick={send}>{busy ? "Committing…" : WORDS.commitPlan}</Button>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

export function PlanPreviews() {
  const layout = useLayout();
  const touch = layout !== "laptop";
  const [params] = useSearchParams();
  const focus = Number(params.get("focus")) || 0; // opened from an alert: the fix is the card to look at
  const [rows, setRows] = React.useState<any[] | null>(null);
  const [owner, setOwner] = React.useState(false);
  const [error, setError] = React.useState("");
  const [picked, setPicked] = React.useState<number[]>([]);
  const [compared, setCompared] = React.useState<any>(null);
  const [committing, setCommitting] = React.useState<any>(null);
  const [making, setMaking] = React.useState(false);
  const [showAll, setShowAll] = React.useState(false);

  const load = React.useCallback(async () => {
    try { setRows((await planPreviews.list()).items); setError(""); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); }
  }, []);
  React.useEffect(() => { void load(); personas.me().then((m: any) => setOwner(Boolean(m?.plan_owner))).catch(() => setOwner(false)); }, [load]);
  // while a preview is still being planned, look again until it is ready
  const building = (rows ?? []).some((r) => r.build_state === "running");
  React.useEffect(() => {
    if (!building) return;
    const t = setInterval(() => void load(), 1500);
    return () => clearInterval(t);
  }, [building, load]);

  const make = async () => {
    setMaking(true);
    try { await planPreviews.create({}); await load(); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); }
    setMaking(false);
  };
  const toggle = (id: number) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id].slice(-2)));
  const compare = async () => { try { setCompared(await planPreviews.compare(picked)); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); } };
  const discard = async (id: number) => { try { await planPreviews.discard(id); setPicked((p) => p.filter((x) => x !== id)); setCompared(null); await load(); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); } };

  const shown = (rows ?? []).filter((r) => showAll || !["Discarded", "Superseded"].includes(r.status));
  return (
    <Page title={WORDS.planPreviews} actions={<>
      <Button asChild variant="secondary" size={touch ? "large" : "default"}><Link to="/planning/inputs">{WORDS.planInputs}</Link></Button>
      <Button size={touch ? "large" : "default"} disabled={making} onClick={make}>{making ? "Planning…" : WORDS.newPreview}</Button>
    </>}>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {focus ? <p className="rounded-ui border border-accent p-3" data-from-alert>You came from an alert. The highlighted preview is the plan worked out again with the change.</p> : null}
      {rows === null && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
      {rows && shown.length === 0 ? <p className="text-muted">No previews yet. “{WORDS.newPreview}” plans what is needed now; change a planning input and a new preview appears by itself.</p> : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" disabled={picked.length !== 2} onClick={compare}>{picked.length === 2 ? "Compare the two side by side" : "Tick two previews to compare"}</Button>
        <label className="flex items-center gap-2 text-sm text-muted"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Show old and discarded previews</label>
      </div>
      {compared ? <SideBySide data={compared} /> : null}
      <div className={cn("grid gap-4", layout === "phone" ? "grid-cols-1" : "grid-cols-2")}>
        {shown.map((p) => (
          <Card key={p.id} className={cn("flex flex-col gap-3", p.id === focus && "ring-2 ring-accent")} data-preview={p.id} ref={(el) => { if (el && p.id === focus) el.scrollIntoView?.({ block: "center" }); }}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="text-lg font-semibold">{p.name}</h2>
                <div className="text-sm text-muted">{p.created_by_name ? `${p.created_by_name} · ` : ""}{localStamp(p.created_at ?? "")}</div>
                {p.change_note ? <div className="text-sm text-muted">{p.change_note}</div> : null}
              </div>
              <div className="flex items-center gap-2">
                {p.build_state === "running" ? <Badge tone="attention">Planning…</Badge> : null}
                <Badge tone={tone(p.status)}>{p.status === "Preview" ? "Preview" : p.status}</Badge>
              </div>
            </div>
            <Scorecard p={p} />
            {p.commit ? <p className="text-sm text-muted">Committed by {p.commit.committed_by_name}{p.commit.reason ? ` — “${p.commit.reason}”` : ""}</p> : null}
            <div className="mt-auto flex flex-wrap items-center gap-3">
              <label className={cn("flex items-center gap-2", touch && "min-h-11")}><input type="checkbox" aria-label={`Compare ${p.name}`} checked={picked.includes(p.id)} onChange={() => toggle(p.id)} /> {WORDS.compare}</label>
              {p.status === "Preview" && p.build_state === "ready" ? (owner
                ? <Button size={touch ? "large" : "default"} onClick={() => setCommitting(p)}>{WORDS.commitPlan}</Button>
                : <span className="text-sm font-semibold text-muted" data-only-head>{WORDS.onlyPlanningHead}</span>) : null}
              {p.status === "Preview" ? <Button variant="ghost" size="small" onClick={() => discard(p.id)}>Discard</Button> : null}
            </div>
          </Card>
        ))}
      </div>
      {committing ? <CommitDialog preview={committing} open onOpenChange={(o) => { if (!o) setCommitting(null); }} onDone={() => void load()} /> : null}
    </Page>
  );
}
