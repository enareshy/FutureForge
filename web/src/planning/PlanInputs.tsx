// Planning inputs (D4): lead time, lot size, safety stock and the shifts running at each work centre, as plain fields. Beside each typed value sits what the formulas
// suggest; a suggestion only fills the field when it is tapped, and nothing is saved until Save. Saving plans again in the background and shows the new scorecard.
import * as React from "react";
import { Link } from "react-router-dom";
import { planPreviews } from "../api.js";
import { Badge, Button, Card, Input, Page, WORDS, cn, useLayout } from "../ui/index.ts";

const FIELDS = [
  { key: "lead_time_days", label: "Lead time (days)", suggest: null },
  { key: "min_lot", label: "Lot size", suggest: "min_lot" },
  { key: "safety_stock", label: "Safety stock", suggest: "safety_stock" },
] as const;

function Watching({ preview }: { preview: any }) {
  const [now, setNow] = React.useState(preview);
  React.useEffect(() => {
    setNow(preview);
    let live = true;
    const tick = async () => {
      try { const p = await planPreviews.get(preview.id); if (live) { setNow(p); if (p.build_state === "running") setTimeout(tick, 1000); } } catch { /* keep what is shown */ }
    };
    if (preview.build_state === "running") setTimeout(tick, 800);
    return () => { live = false; };
  }, [preview.id]);
  const c = now.scorecard ?? {};
  return (
    <Card className="flex flex-wrap items-center justify-between gap-3 border-accent" role="status" data-replanned={now.id}>
      <div>
        <div className="font-semibold">{now.build_state === "running" ? "Planning again…" : now.build_state === "failed" ? "Planning again failed" : "New preview ready"}: {now.name}</div>
        {now.build_state === "ready" ? <div className="text-sm text-muted" data-new-scorecard>{c.orders_on_time} on time · {c.orders_late} late · {c.late_days_total} late days · {c.new_purchase_orders} requisitions · {c.new_work_orders} work orders</div> : null}
        {now.build_state === "failed" ? <div className="text-sm text-danger">{now.build_error}</div> : null}
      </div>
      <Button asChild variant="secondary"><Link to="/planning/previews">See the previews</Link></Button>
    </Card>
  );
}

function ItemRow({ row, onSaved, onError }: { row: any; onSaved: (p: any) => void; onError: (m: string) => void }) {
  const [draft, setDraft] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);
  const typed = (k: string) => draft[k] ?? String(row[k]);
  const changed = FIELDS.filter((f) => draft[f.key] !== undefined && Number(draft[f.key]) !== Number(row[f.key]));
  const save = async () => {
    setBusy(true);
    try {
      const body: Record<string, number> = {};
      for (const f of changed) body[f.key] = Number(draft[f.key]);
      const r = await planPreviews.saveItem(row.item, body);
      setDraft({});
      onSaved(r.preview);
    } catch (e: any) { onError(e?.message ?? "Could not save"); }
    setBusy(false);
  };
  const s = row.suggested ?? {};
  return (
    <Card className="flex flex-col gap-3" data-input-item={row.item}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><span className="text-lg font-semibold">{row.item}</span> <span className="text-muted">{row.name}</span></div>
        <div className="flex items-center gap-2">{row.configured === false ? <Badge tone="attention">No values yet</Badge> : null}{s.abc_class ? <Badge tone={s.abc_class === "A" ? "attention" : "neutral"}>Class {s.abc_class}</Badge> : null}<Badge tone="neutral">{row.supply === "MAKE" ? "Made here" : row.supply === "BUY" ? "Bought" : "From stock"}</Badge></div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {FIELDS.map((f) => {
          const suggestion = f.suggest ? s[f.suggest] : null;
          return (
            <div key={f.key} className="flex flex-col gap-1">
              <label className="text-sm font-semibold text-muted" htmlFor={`${row.item}-${f.key}`}>{f.label}</label>
              <Input id={`${row.item}-${f.key}`} inputMode="decimal" value={typed(f.key)} onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))} />
              {suggestion !== null && suggestion !== undefined ? (
                <button type="button" className="min-h-9 self-start text-left text-sm text-accent underline" aria-label={`${WORDS.useSuggestion} ${suggestion} for ${f.label} of ${row.item}`} onClick={() => setDraft((d) => ({ ...d, [f.key]: String(suggestion) }))}>
                  {WORDS.suggested}: {suggestion} — tap to use
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {(s.notes ?? []).length ? <p className="text-sm text-muted">{(s.notes as string[]).join("; ")}</p> : null}
      <div className="flex justify-end"><Button disabled={!changed.length || busy} onClick={save} aria-label={`Save ${row.item}`}>{busy ? "Saving…" : WORDS.save}</Button></div>
    </Card>
  );
}

function CentreRow({ c, onSaved, onError }: { c: any; onSaved: (p: any) => void; onError: (m: string) => void }) {
  const [value, setValue] = React.useState(String(c.shifts_running));
  const [busy, setBusy] = React.useState(false);
  const save = async () => {
    setBusy(true);
    try { onSaved((await planPreviews.saveShifts(c.code, { shifts_running: Number(value) })).preview); } catch (e: any) { onError(e?.message ?? "Could not save"); }
    setBusy(false);
  };
  return (
    <Card className="flex flex-wrap items-end justify-between gap-3" data-centre-input={c.code}>
      <div>
        <div className="text-lg font-semibold">{c.name || c.code}</div>
        <div className="text-sm text-muted">{c.own_calendar ? c.shifts.map((s: any) => `${s.name} ${s.start_time}–${s.end_time}${s.status === "ACTIVE" ? "" : " (off)"}`).join(" · ") : "Uses the shifts of the site it belongs to"}</div>
      </div>
      {c.own_calendar ? (
        <div className="flex items-end gap-3">
          <div className="flex flex-col gap-1">
            <label className="text-sm font-semibold text-muted" htmlFor={`shifts-${c.code}`}>Shifts running (of {c.shifts_defined})</label>
            <Input id={`shifts-${c.code}`} className="w-28" inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} />
          </div>
          <Button disabled={busy || Number(value) === c.shifts_running} onClick={save} aria-label={`Save shifts of ${c.code}`}>{busy ? "Saving…" : WORDS.save}</Button>
        </div>
      ) : null}
    </Card>
  );
}

export function PlanInputs() {
  const layout = useLayout();
  const [data, setData] = React.useState<any>(null);
  const [error, setError] = React.useState("");
  const [q, setQ] = React.useState("");
  const [latest, setLatest] = React.useState<any>(null);

  const load = React.useCallback(async () => {
    try { setData(await planPreviews.inputs({ q, page_size: 50 })); setError(""); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); }
  }, [q]);
  React.useEffect(() => { const t = setTimeout(() => void load(), q ? 250 : 0); return () => clearTimeout(t); }, [load, q]);

  const saved = (preview: any) => { setLatest(preview); setError(""); void load(); };
  return (
    <Page title={WORDS.planInputs} actions={<Button asChild variant="secondary" size={layout === "laptop" ? "default" : "large"}><Link to="/planning/previews">{WORDS.planPreviews}</Link></Button>} subtitle="Change a number and save: the plan is worked out again in the background and a new preview appears. A suggested value is only a suggestion until you tap it.">
      {latest ? <Watching preview={latest} /> : null}
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {data === null && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
      {data ? (
        <>
          <h2 className="text-xl font-semibold">Work centres</h2>
          <div className="flex flex-col gap-3">{data.work_centres.map((c: any) => <CentreRow key={c.code} c={c} onSaved={saved} onError={setError} />)}</div>
          <h2 className="text-xl font-semibold">Items</h2>
          <Input aria-label="Search items" placeholder="Search by item number or name" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className={cn("grid gap-3", layout === "phone" ? "grid-cols-1" : "grid-cols-1")}>{data.items.map((r: any) => <ItemRow key={r.item} row={r} onSaved={saved} onError={setError} />)}</div>
        </>
      ) : null}
    </Page>
  );
}
