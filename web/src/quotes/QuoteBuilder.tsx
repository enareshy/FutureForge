// The quote builder (D3): pick a customer, then for each line a model, its options and a quantity. The price and the delivery date update as you pick;
// a combination that breaks a rule says which, in plain words. One main action (Save); everything else is a small step beside it, the cost and the
// parts behind "Details".
import * as React from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ProjectPicker } from "../projects/ProjectPicker.tsx";
import { sales as salesApi } from "../api.js";
import { Badge, Button, Card, Field, Input, Page, Select, Textarea, WORDS, cn, count, useLayout } from "../ui/index.ts";

interface Option { code: string; name: string; is_default: boolean; active: boolean }
interface Group { code: string; name: string; required: boolean; options: Option[] }
interface Model { item: string; name: string; groups: Group[] }
interface Preview {
  unit_cost: number; list_price: number; unit_price: number; margin_percent: number; promise_date: string | null; promise_constraint: string; currency: string; needs_head_approval: boolean;
  breakdown: { cost: { material: number; labour: number; overhead: number; total_cost: number; material_lines: any[]; labour_lines: any[] }; bom: any[]; routing: any[]; warnings: string[] };
}
interface Line { key: number; model: string; options: Record<string, string>; quantity: string; unit_price: string; preview?: Preview; error?: string; busy?: boolean; note?: string }

let nextKey = 1;
/** A saved line as the price preview the page shows (its cost breakdown completed where an older quote did not keep it). */
const savedPreview = (l: any, q: any): Preview => {
  const b = l.breakdown && typeof l.breakdown === "object" ? l.breakdown : {};
  const cost = b.cost && typeof b.cost === "object" ? b.cost : {};
  return {
    unit_cost: Number(l.unit_cost) || 0, list_price: Number(l.list_price) || 0, unit_price: Number(l.unit_price) || 0, margin_percent: Number(l.margin_percent) || 0,
    promise_date: l.promise_date ?? null, promise_constraint: l.promise_constraint ?? "", currency: q.currency ?? "", needs_head_approval: q.needs_head_approval === true,
    breakdown: { ...b, cost: { material: 0, labour: 0, overhead: 0, total_cost: 0, material_lines: [], labour_lines: [], ...cost }, bom: Array.isArray(b.bom) ? b.bom : [], routing: Array.isArray(b.routing) ? b.routing : [], warnings: Array.isArray(b.warnings) ? b.warnings : [] },
  } as Preview;
};
const money = (n: number, currency = "") => `${currency ? `${currency} ` : ""}${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const defaultsOf = (m?: Model) => Object.fromEntries((m?.groups ?? []).map((g) => [g.code, g.options.find((o) => o.is_default && o.active)?.code ?? ""]).filter(([, v]) => v));
const statusTone = (s: string) => (s === "Approved" || s === "Won" ? "good" : s === "Rejected" || s === "Lost" ? "alert" : s === "Sent" ? "attention" : "neutral");

export function QuoteBuilder() {
  const { ref } = useParams();
  const navigate = useNavigate();
  const layout = useLayout();
  const touch = layout !== "laptop";
  const [models, setModels] = React.useState<Model[]>([]);
  const [quote, setQuote] = React.useState<any>(null);
  const [customer, setCustomer] = React.useState("");
  const [searchParams] = useSearchParams();
  const [projectId, setProjectId] = React.useState<number | null>(null);
  const [openProject, setOpenProject] = React.useState(false);
  // sending it again after it was sent back: an optional note to whoever sent it back
  const [resendNote, setResendNote] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const [lines, setLines] = React.useState<Line[]>([]);
  const [message, setMessage] = React.useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [showDetails, setShowDetails] = React.useState<number | null>(null);
  const timers = React.useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const latest = React.useRef(new Map<number, number>());
  // a rejected quote is back with its maker: it can be changed and sent again
  const editable = !quote || quote.status === "Draft" || quote.status === "Rejected";

  const price = React.useCallback((line: Line) => {
    const wait = timers.current.get(line.key);
    if (wait) clearTimeout(wait);
    if (!line.model) return; // no product chosen yet: nothing to price
    timers.current.set(line.key, setTimeout(async () => {
      const stamp = (latest.current.get(line.key) ?? 0) + 1;
      latest.current.set(line.key, stamp);
      setLines((ls) => ls.map((l) => (l.key === line.key ? { ...l, busy: true } : l)));
      try {
        const body = { model: line.model, options: line.options, quantity: Number(line.quantity), unit_price: line.unit_price === "" ? null : Number(line.unit_price) };
        const preview = await salesApi.preview(body);
        if (latest.current.get(line.key) === stamp) setLines((ls) => ls.map((l) => (l.key === line.key ? { ...l, preview, error: undefined, busy: false } : l)));
      } catch (e: any) {
        if (latest.current.get(line.key) === stamp) setLines((ls) => ls.map((l) => (l.key === line.key ? { ...l, preview: undefined, error: e?.message ?? WORDS.couldNotLoad, busy: false } : l)));
      }
    }, 350));
  }, []);

  React.useEffect(() => {
    let live = true;
    (async () => {
      try {
        const opening = ref && ref !== "new";
        const [models, q] = await Promise.all([salesApi.models(), opening ? salesApi.get(ref) : Promise.resolve(null)]);
        const list = models.items as Model[];
        if (!live) return;
        setModels(list);
        if (opening) {
          setQuote(q); setCustomer(q.customer); setNotes(q.notes); setProjectId(q.project?.id ?? null);
          // each line shows what was saved at once (a sent or decided quote is not priced again; a draft is, in the background)
          const ls: Line[] = q.lines.map((l: any) => ({ key: nextKey++, model: l.model, options: l.options, quantity: String(l.quantity), unit_price: l.price_overridden ? String(l.unit_price) : "", preview: savedPreview(l, q) }));
          setLines(ls);
          if (q.status === "Draft" || q.status === "Rejected") ls.forEach(price);
        } else {
          // a new quote starts with an empty line: the seller chooses the product
          setLines([{ key: nextKey++, model: "", options: {}, quantity: "1", unit_price: "" }]);
        }
      } catch (e: any) {
        if (live) setMessage({ tone: "error", text: e?.message ?? WORDS.couldNotLoad });
      }
    })();
    return () => { live = false; timers.current.forEach(clearTimeout); };
  }, [ref, price]);

  const change = (key: number, patch: Partial<Line>) => {
    setLines((ls) => ls.map((l) => {
      if (l.key !== key) return l;
      const next = { ...l, ...patch };
      price(next);
      return next;
    }));
  };
  // A new model keeps every choice it also offers (the casing, the seal); only a choice the new model does not have goes back to its default, and the line says which.
  const setModel = (key: number, item: string) => {
    const m = models.find((x) => x.item === item);
    const before = lines.find((l) => l.key === key)?.options ?? {};
    const kept = Object.fromEntries((m?.groups ?? []).map((g) => [g.code, g.options.some((o) => o.active && o.code === before[g.code]) ? before[g.code] : defaultsOf(m)[g.code] ?? ""]).filter(([, v]) => v));
    const reset = (m?.groups ?? []).filter((g) => before[g.code] && kept[g.code] !== before[g.code]).map((g) => g.name.toLowerCase());
    change(key, { model: item, options: kept, preview: undefined, note: reset.length ? `${m?.name ?? item} does not offer the ${reset.join(" and ")} you chose: set to its default.` : undefined });
  };

  const body = () => ({ customer, notes, ...(projectId != null && !quote ? { project_id: projectId } : {}), lines: lines.map((l) => ({ model: l.model, options: l.options, quantity: Number(l.quantity), unit_price: l.unit_price === "" ? null : Number(l.unit_price) })) });
  const run = async (what: () => Promise<any>, done: string, then?: (r: any) => void) => {
    setBusy(true); setMessage(null);
    try { const r = await what(); setQuote(r); setMessage({ tone: "ok", text: done }); then?.(r); } catch (e: any) { setMessage({ tone: "error", text: e?.message ?? WORDS.couldNotLoad }); } finally { setBusy(false); }
  };
  const save = () => run(() => (quote ? salesApi.update(quote.number, body()) : salesApi.create(body())), "Saved.", (r) => { if (!quote) navigate(`/quotes/${r.number}`, { replace: true }); });
  const resending = quote?.status === "Rejected";
  const sentBackBy = quote?.sent_back?.by ?? "the Sales head";
  const sendOut = () => run(async () => { const saved = quote ? await salesApi.update(quote.number, body()) : await salesApi.create(body()); return salesApi.submit(saved.number, resending && resendNote.trim() ? { note: resendNote.trim() } : {}); }, resending ? `The quote is sent again to ${sentBackBy}.` : "The quote is sent.", (r) => { setResendNote(""); if (!quote) navigate(`/quotes/${r.number}`, { replace: true }); });
  const approve = () => run(() => salesApi.approve(quote.number, openProject && !quote.project ? { create_project: true } : {}), openProject && !quote.project ? "Approved. The project and its customer orders are created." : "Approved. The customer orders are created.");
  const reject = () => { const note = window.prompt("Why is the quote rejected? The reason goes back to whoever made it."); if (note) run(() => salesApi.reject(quote.number, { note }), "The quote is rejected and sent back to whoever made it."); };
  // the Sales head reminds the maker; a cancelled note sends nothing (an empty one sends the reminder without a note)
  const remind = () => { const note = window.prompt(`A note for ${quote.sent_back?.to ?? "the person who made it"} (optional)`, ""); if (note !== null) run(() => salesApi.remind(quote.number, note.trim() ? { note: note.trim() } : {}), `Reminder sent to ${quote.sent_back?.to ?? "the person who made it"}.`); };
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const lost = () => { const note = window.prompt("Why was the quote lost?"); if (note) run(() => salesApi.lost(quote.number, { note }), "The quote is marked as lost."); };
  const print = async () => {
    try { const { blob } = await salesApi.pdf(quote.number); window.open(URL.createObjectURL(blob), "_blank"); } catch (e: any) { setMessage({ tone: "error", text: e?.message ?? WORDS.couldNotLoad }); }
  };

  const currency = lines.find((l) => l.preview)?.preview?.currency ?? quote?.currency ?? "";
  const total = lines.reduce((t, l) => t + (l.preview ? l.preview.unit_price * (Number(l.quantity) || 0) : 0), 0);
  const later = lines.map((l) => l.preview?.promise_date ?? quote?.lines?.[0]?.promise_date).filter(Boolean).sort().at(-1);
  const needsHead = lines.some((l) => l.preview?.needs_head_approval) || quote?.needs_head_approval;
  // a line in error, or changes not saved yet: the saved quote is not what is on screen, so it is not decided until the lines are right and saved
  const linesOk = lines.every((l) => !l.error && !l.busy);
  const canSave = editable && customer.trim() !== "" && lines.length > 0 && lines.every((l) => l.model && Number(l.quantity) > 0 && l.preview && !l.error);

  // a saved quote is shown once it is loaded, never as an empty new quote first
  if (ref && ref !== "new" && !quote) {
    return (
      <Page title="Quote">
        {message ? <p role="alert" className="rounded-ui border border-danger px-4 py-3 text-danger">{message.text}</p> : <p className="text-muted">{`Opening quote ${ref}…`}</p>}
      </Page>
    );
  }

  return (
    <Page
      title={quote ? `Quote ${quote.number}` : WORDS.newQuote}
      actions={<>
        {quote ? <Badge tone={statusTone(quote.status)}>{quote.status}</Badge> : null}
        {quote ? <Button variant="secondary" size={touch ? "large" : "default"} onClick={print}>{WORDS.printQuote}</Button> : null}
      </>}
    >
      {quote?.sent_back ? <p role="status" aria-label="Sent back" className="rounded-ui border border-danger px-4 py-3">{quote.sent_back.by} sent this quote back: {quote.sent_back.reason}. Change it and send it again, or mark it lost.{quote.sent_back.reminded ? ` Reminded ${quote.sent_back.reminded.count} ${quote.sent_back.reminded.count === 1 ? "time" : "times"}, last by ${quote.sent_back.reminded.by ?? "the Sales head"}${quote.sent_back.reminded.at ? ` on ${when(quote.sent_back.reminded.at)}` : ""}.` : ""}</p> : null}
      {quote?.resent ? <p role="status" aria-label="Sent again" className="rounded-ui border border-border px-4 py-3">{quote.resent.by ?? "The person who made it"} sent this again{quote.resent.note ? `: “${quote.resent.note}”` : " without a note"}. It was sent back for: {quote.resent.rejected_for}.</p> : null}
      {quote?.remind_after ? <p className="text-sm text-muted">You can send another reminder after {when(quote.remind_after)}.</p> : null}
      {message ? <p role={message.tone === "error" ? "alert" : "status"} className={cn("rounded-ui border px-4 py-3", message.tone === "error" ? "border-danger text-danger" : "border-ok text-ok")}>{message.text}</p> : null}

      <Card className="grid gap-4 md:grid-cols-2">
        <ProjectPicker value={projectId} disabled={Boolean(quote)} initialNumber={searchParams.get("project")} onChange={setProjectId} onPicked={(p) => { if (p && !customer.trim()) setCustomer(p.customer); }} />
        <Field label={WORDS.customer}><Input value={customer} disabled={!editable} onChange={(e) => setCustomer(e.target.value)} placeholder="Who is this quote for?" /></Field>
        <Field label="Notes (shown on the printed quote)"><Textarea value={notes} disabled={!editable} onChange={(e) => setNotes(e.target.value)} /></Field>
      </Card>

      {lines.map((l, i) => {
        const model = models.find((m) => m.item === l.model);
        return (
          <Card key={l.key} className="flex flex-col gap-4" data-line={i + 1}>
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold">Line {i + 1}</h2>
              {editable && lines.length > 1 ? <Button variant="secondary" size="small" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>Remove line</Button> : null}
            </div>
            <div className={cn("grid gap-4", layout === "phone" ? "grid-cols-1" : "grid-cols-2 xl:grid-cols-4")}>
              <Field label={WORDS.model}>
                <Select value={l.model} disabled={!editable} onChange={(e) => setModel(l.key, e.target.value)}>
                  {!l.model ? <option value="" disabled>Choose a product</option> : null}
                  {models.map((m) => <option key={m.item} value={m.item}>{m.name}</option>)}
                </Select>
              </Field>
              {(model?.groups ?? []).map((g) => (
                <Field key={g.code} label={g.name}>
                  <Select value={l.options[g.code] ?? ""} disabled={!editable} onChange={(e) => change(l.key, { options: { ...l.options, [g.code]: e.target.value }, note: undefined })}>
                    {!g.required || !l.options[g.code] ? <option value="">—</option> : null}
                    {g.options.filter((o) => o.active).map((o) => <option key={o.code} value={o.code}>{o.name}</option>)}
                  </Select>
                </Field>
              ))}
              <Field label={WORDS.quantity}><Input type="number" min={1} value={l.quantity} disabled={!editable} onChange={(e) => change(l.key, { quantity: e.target.value })} /></Field>
            </div>

            <div aria-live="polite" className="rounded-ui bg-surface-2 p-4">
              {l.error ? <p className="font-semibold text-danger" data-problem>{l.error}</p> : null}
              {l.note && !l.error ? <p className="text-sm text-muted" data-option-note>{l.note}</p> : null}
              {!l.error && !l.preview ? <p className="text-muted">{l.model ? "Working out the price…" : "Choose a product to see its price and delivery date."}</p> : null}
              {l.preview && !l.error ? (
                <div className={cn("grid gap-4", layout === "phone" ? "grid-cols-1" : "grid-cols-3")}>
                  <div><div className="text-sm text-muted">{WORDS.unitPrice}</div><div className="text-2xl font-bold">{money(l.preview.unit_price, l.preview.currency)}</div>
                    <div className="text-sm text-muted">{WORDS.margin} {l.preview.margin_percent}% · {WORDS.total} {money(l.preview.unit_price * (Number(l.quantity) || 0), l.preview.currency)}</div></div>
                  <div><div className="text-sm text-muted">{WORDS.deliveryDate}</div><div className="text-2xl font-bold">{l.preview.promise_date ?? "—"}</div></div>
                  <div><div className="text-sm text-muted">{WORDS.whatSetsTheDate}</div><div className="text-base">{l.preview.promise_constraint || "—"}</div></div>
                </div>
              ) : null}
            </div>

            {l.preview && !l.error ? (
              <div>
                <Button variant="ghost" size="small" onClick={() => setShowDetails(showDetails === l.key ? null : l.key)} aria-expanded={showDetails === l.key}>{WORDS.details}</Button>
                {showDetails === l.key ? (
                  <div className="mt-3 flex flex-col gap-3 text-sm">
                    <Field label="Price each (leave empty for the list price)" hint={`List price ${money(l.preview.list_price, l.preview.currency)}`}>
                      <Input type="number" min={0} step="0.01" value={l.unit_price} disabled={!editable} onChange={(e) => change(l.key, { unit_price: e.target.value })} />
                    </Field>
                    <p>Cost each {money(l.preview.unit_cost, l.preview.currency)}: material {money(l.preview.breakdown.cost.material, l.preview.currency)}, work {money(l.preview.breakdown.cost.labour, l.preview.currency)}, overhead {money(l.preview.breakdown.cost.overhead, l.preview.currency)} (for {count(Number(l.quantity) || 0, "unit")}).</p>
                    <p>{count(l.preview.breakdown.bom.length, "part line")} and {count(l.preview.breakdown.routing.length, "work step")}.</p>
                    {l.preview.breakdown.warnings.length ? <ul className="list-disc pl-5 text-warn">{l.preview.breakdown.warnings.map((w, k) => <li key={k}>{w}</li>)}</ul> : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </Card>
        );
      })}

      {editable ? (
        <Button variant="secondary" className="self-start" size={touch ? "large" : "default"} onClick={() => { const l: Line = { key: nextKey++, model: "", options: {}, quantity: "1", unit_price: "" }; setLines((ls) => [...ls, l]); }}>Add a line</Button>
      ) : null}

      <Card className="flex flex-wrap items-center justify-between gap-4" data-totals>
        <div>
          <div className="text-sm text-muted">{WORDS.total}</div>
          <div className="text-3xl font-bold">{money(quote && !editable ? quote.total_price : total, currency)}</div>
          <div className="text-sm text-muted">{later ? `${WORDS.deliveryDate}: ${later}` : ""}</div>
          {needsHead ? <Badge tone="attention" className="mt-2">{WORDS.needsSalesHead}</Badge> : null}
          {quote?.approval_reason && needsHead ? <p className="mt-1 text-sm text-muted">{quote.approval_reason}</p> : null}
        </div>
        <div className="flex flex-col gap-3">
          {/* sending it again after it was sent back: the note to whoever sent it back, on its own line above the buttons */}
          {resending ? <Field label={`Note for ${sentBackBy} (optional)`} className="min-w-72"><Textarea value={resendNote} maxLength={1000} onChange={(e) => setResendNote(e.target.value)} placeholder="What changed, or why nothing needed to" /></Field> : null}
          <div className="flex flex-wrap gap-2">
            {editable ? <Button size={touch ? "large" : "default"} disabled={!canSave || busy} onClick={save}>{WORDS.save}</Button> : null}
            {editable ? <Button variant="secondary" size={touch ? "large" : "default"} disabled={!canSave || busy} onClick={sendOut}>{WORDS.sendQuote}</Button> : null}
            {quote && !quote.project && (quote.status === "Draft" || quote.status === "Sent") ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={openProject} onChange={(e) => setOpenProject(e.target.checked)} />Open a project from this quote</label> : null}
            {quote && (quote.status === "Draft" || quote.status === "Sent") && quote.may_approve !== false ? <Button variant="secondary" size={touch ? "large" : "default"} disabled={busy || !linesOk} title={linesOk ? undefined : "Correct the lines first"} onClick={approve}>{WORDS.approve}</Button> : null}
            {quote && (quote.status === "Draft" || quote.status === "Sent") ? <Button variant="ghost" size={touch ? "large" : "default"} disabled={busy || !linesOk} title={linesOk ? undefined : "Correct the lines first"} onClick={reject}>{WORDS.reject}</Button> : null}
            {quote?.may_remind ? <Button variant="secondary" size={touch ? "large" : "default"} disabled={busy} onClick={remind}>Send a reminder</Button> : null}
            {quote && (quote.status === "Draft" || quote.status === "Sent" || quote.status === "Rejected") ? <Button variant="ghost" size={touch ? "large" : "default"} disabled={busy} onClick={lost}>{WORDS.markLost}</Button> : null}
            </div>
        </div>
      </Card>

      {quote?.lines?.some((l: any) => l.demand_number) ? (
        <Card>
          <h2 className="mb-2 text-lg font-semibold">Customer orders</h2>
          <ul className="list-disc pl-5">{quote.lines.filter((l: any) => l.demand_number).map((l: any) => <li key={l.id}>{l.demand_number}: {count(l.quantity, "unit")} of {l.model_name}, due {l.promise_date}</li>)}</ul>
        </Card>
      ) : null}
    </Page>
  );
}
