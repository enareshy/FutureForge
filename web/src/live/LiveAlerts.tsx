// The pop-up (toast) and the alert badge, on every device: when the plan watcher raises an alert for this person, a banner appears within seconds with what broke
// in plain words; one tap opens the ready fix. The same alerts are listed in the alert centre.
import * as React from "react";
import { Link, useNavigate } from "react-router-dom";
import { Badge, Button, cn } from "../ui/index.ts";
import { useLive } from "./useLive.ts";
import { useAlertCount } from "./useAlertCount.ts";

interface Toast { key: number; alertId: number; title: string; severity: string; cause: string; fix: number | null }
const SHOWN_FOR_MS = 20000;

/**
 * `badge`: the floating alert button (laptop and tablet). On the phone layout the persona shell shows the same count on its bottom bar instead, so the
 * button would only cover the bar. The number is the one the alert screen lists: open plan alerts plus unread notifications.
 */
export function LiveAlerts({ badge = true }: { badge?: boolean } = {}) {
  const navigate = useNavigate();
  const [toasts, setToasts] = React.useState<Toast[]>([]);
  const alerts = useAlertCount();
  const open = alerts.total;

  useLive("alert.raised", (d) => {
    const toast: Toast = { key: Date.now() + Math.random(), alertId: d.alert_id, title: d.title, severity: d.severity, cause: d.cause ?? "", fix: d.fix_preview_id ?? null };
    setToasts((t) => [toast, ...t].slice(0, 3));
    setTimeout(() => setToasts((t) => t.filter((x) => x.key !== toast.key)), SHOWN_FOR_MS);
  });

  // D18: the alert opens as an event quest (the story, what it hits, the moves); its ready fix is one of the moves
  const go = (t: Toast) => { setToasts((x) => x.filter((y) => y.key !== t.key)); navigate(`/events/${t.alertId}`); };
  return (
    <>
      {badge && (alerts.planAllowed || alerts.unreadAllowed) ? (
        <Link to="/planning/alerts" aria-label={`Alerts, ${open} open`} className="fixed bottom-4 right-4 z-30 flex min-h-12 min-w-12 items-center justify-center gap-2 rounded-full border border-border bg-surface px-4 text-foreground shadow-lg no-underline" data-alert-badge>
          <span aria-hidden>🔔</span>
          {open ? <span className="rounded-full bg-danger px-2 text-sm font-bold text-danger-foreground" data-open-alerts>{open}</span> : null}
        </Link>
      ) : null}
      <div className="pointer-events-none fixed inset-x-2 top-2 z-50 flex flex-col gap-2 sm:left-auto sm:right-4 sm:top-4 sm:w-[28rem]" aria-live="assertive" data-toasts>
        {toasts.map((t) => (
          <div key={t.key} role="alert" className={cn("pointer-events-auto rounded-ui border bg-surface p-4 text-foreground shadow-xl", t.severity === "critical" ? "border-danger" : "border-accent")} data-toast={t.alertId}>
            <div className="mb-1 flex items-center gap-2"><Badge tone={t.severity === "critical" ? "alert" : "attention"}>{t.severity === "critical" ? "Needs action" : "Heads up"}</Badge></div>
            <div className="text-base font-semibold">{t.title}</div>
            {t.cause ? <div className="text-sm text-muted">{t.cause}</div> : null}
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="large" onClick={() => setToasts((x) => x.filter((y) => y.key !== t.key))}>Later</Button>
              <Button size="large" onClick={() => go(t)}>Play this event</Button>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
