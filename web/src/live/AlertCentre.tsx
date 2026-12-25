// The alert centre: every open alert for this person, what it touches, and the ready fix; then the person's unread notifications (D14), so one screen holds the
// one alert number the home and the badge show. In the sample company it also holds the test button "Supplier confirms late".
import * as React from "react";
import { Link } from "react-router-dom";
import { notifications, planPreviews } from "../api.js";
import { Badge, Button, Card, Page, WORDS, count, useLayout } from "../ui/index.ts";
import { useLive } from "./useLive.ts";

export function AlertCentre() {
  const touch = useLayout() !== "laptop";
  const [rows, setRows] = React.useState<any[] | null>(null);
  const [planAllowed, setPlanAllowed] = React.useState(true);
  const [unread, setUnread] = React.useState<any[] | null>(null);
  const [unreadTotal, setUnreadTotal] = React.useState(0);
  const [error, setError] = React.useState("");
  const [tests, setTests] = React.useState<any>({ allowed: false, events: [] });
  const [busy, setBusy] = React.useState("");

  const load = React.useCallback(async () => {
    try { setRows((await planPreviews.alerts("open")).items); setPlanAllowed(true); setError(""); }
    catch (e: any) {
      // a person who may not read plan previews has no plan alerts: the section is left out, not shown as an error
      if (e?.status === 403 || e?.status === 404 || e?.status === 409) { setPlanAllowed(false); setRows([]); } else setError(e?.message ?? WORDS.couldNotLoad);
    }
  }, []);
  const loadUnread = React.useCallback(async () => {
    try {
      const res = await notifications.inbox("?unread=true&pageSize=50");
      setUnread(res?.items ?? []);
      setUnreadTotal(Number(res?.total ?? (res?.items ?? []).length));
    } catch { setUnread([]); setUnreadTotal(0); }
  }, []);
  React.useEffect(() => { void load(); void loadUnread(); planPreviews.testEvents().then(setTests).catch(() => setTests({ allowed: false, events: [] })); }, [load, loadUnread]);
  useLive("alert.raised", () => void load());
  useLive("alert.cleared", () => void load());

  const dismiss = async (id: number) => { try { await planPreviews.dismissAlert(id); await load(); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); } };
  const markRead = async (id: number) => { try { await notifications.markRead(id); await loadUnread(); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); } };
  const press = async (ev: any) => { setBusy(ev.key); try { await planPreviews.runTestEvent(ev.path); } catch (e: any) { setError(e?.message ?? WORDS.couldNotLoad); } setBusy(""); };

  return (
    <Page title="Alerts" actions={tests.allowed ? tests.events.map((ev: any) => <Button key={ev.key} variant="secondary" size={touch ? "large" : "default"} disabled={busy === ev.key} onClick={() => press(ev)}>{ev.label}</Button>) : undefined}>
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      {rows === null && !error ? <p className="text-muted">{WORDS.loading}</p> : null}
      {planAllowed ? <h2 className="text-xl font-semibold" data-section="plan">Plan alerts{rows ? ` (${rows.length})` : ""}</h2> : null}
      {planAllowed && rows && rows.length === 0 ? <p className="text-muted">Nothing is broken. The plan is being watched.</p> : null}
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
      <h2 className="mt-6 text-xl font-semibold" data-section="unread">Unread notifications{unread ? ` (${unreadTotal})` : ""}</h2>
      {unread && unread.length === 0 ? <p className="text-muted">You have read everything.</p> : null}
      <ul className="flex flex-col gap-2">
        {(unread ?? []).map((n) => (
          <li key={n.id} data-notification={n.id}>
            <Card className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-semibold">{n.subject || "Notification"}</div>
                <div className="text-sm text-muted">{[n.object_name ? `${n.object_type ?? ""} ${n.object_name}`.trim() : "", String(n.created_at ?? "").slice(0, 16).replace("T", " ")].filter(Boolean).join(" · ")}</div>
              </div>
              <div className="flex gap-2">
                <Button variant="ghost" size={touch ? "large" : "default"} onClick={() => markRead(n.id)}>Mark as read</Button>
                <Button asChild variant="secondary" size={touch ? "large" : "default"}><Link to="/notifications">Open the inbox</Link></Button>
              </div>
            </Card>
          </li>
        ))}
      </ul>
    </Page>
  );
}
