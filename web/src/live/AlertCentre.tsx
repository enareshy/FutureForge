// The alert centre: every open alert for this person, what it touches, and the ready fix. In the sample company it also holds the test button "Supplier confirms late".
import * as React from "react";
import { Link } from "react-router-dom";
import { planPreviews } from "../api.js";
import { Badge, Button, Card, Page, WORDS, count, useLayout } from "../ui/index.ts";
import { useLive } from "./useLive.ts";

export function AlertCentre() {
  const touch = useLayout() !== "laptop";
  const [rows, setRows] = React.useState<any[] | null>(null);
  const [error, setError] = React.useState("");
  const [tests, setTests] = React.useState<any>({ allowed: false, events: [] });
  const [busy, setBusy] = React.useState("");

  const load = React.useCallback(async () => {
    try { setRows((await planPreviews.alerts("open")).items); setError(""); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); }
  }, []);
  React.useEffect(() => { void load(); planPreviews.testEvents().then(setTests).catch(() => setTests({ allowed: false, events: [] })); }, [load]);
  useLive("alert.raised", () => void load());
  useLive("alert.cleared", () => void load());

  const dismiss = async (id: number) => { try { await planPreviews.dismissAlert(id); await load(); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); } };
  const press = async (ev: any) => { setBusy(ev.key); try { await planPreviews.runTestEvent(ev.path); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); } setBusy(""); };

  return (
    <Page title="Alerts" actions={tests.allowed ? tests.events.map((ev: any) => <Button key={ev.key} variant="secondary" size={touch ? "large" : "default"} disabled={busy === ev.key} onClick={() => press(ev)}>{ev.label}</Button>) : undefined}>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {rows === null && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
      {rows && rows.length === 0 ? <p className="text-muted">Nothing is broken. The plan is being watched.</p> : null}
      <div className="flex flex-col gap-3">
        {(rows ?? []).map((a) => (
          <Card key={a.id} className="flex flex-col gap-3" data-alert={a.id}>
            <div className="flex flex-wrap items-center gap-2"><Badge tone={a.severity === "critical" ? "alert" : "attention"}>{a.severity === "critical" ? "Needs action" : "Heads up"}</Badge><span className="text-sm text-muted">{String(a.created_at ?? "").slice(0, 16).replace("T", " ")}</span></div>
            <h2 className="text-lg font-semibold">{a.title}</h2>
            {a.cause ? <p className="text-muted">{a.cause}</p> : null}
            {a.impacted?.work_orders?.length ? (
              <ul className="list-disc pl-5">{a.impacted.work_orders.map((w: any) => <li key={w.number}>{w.number}{w.days_late ? ` — ${count(w.days_late, "day")} late` : ""}{w.customer_orders?.length ? ` · customer order ${w.customer_orders.join(", ")}` : ""}</li>)}</ul>
            ) : null}
            {a.impacted?.shortages?.length ? <ul className="list-disc pl-5">{a.impacted.shortages.map((s: any) => <li key={`${s.item}${s.customer_orders?.join()}${s.note ?? ""}`}>{s.note ? `${s.item}: ${s.note}` : `${s.item} is short`} for customer order {(s.customer_orders ?? []).join(", ")}</li>)}</ul> : null}
            {a.impacted?.affected_work_orders?.length ? <p className="text-sm text-muted">Work orders affected: {a.impacted.affected_work_orders.slice(0, 6).map((w: any) => w.number).join(", ")}{a.impacted.affected_work_orders.length > 6 ? ", …" : ""}</p> : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" size={touch ? "large" : "default"} onClick={() => dismiss(a.id)}>Dismiss</Button>
              {a.fix_preview_id ? <Button asChild size={touch ? "large" : "default"}><Link to={`/planning/previews?focus=${a.fix_preview_id}`}>See the fix</Link></Button> : null}
            </div>
          </Card>
        ))}
      </div>
    </Page>
  );
}
