// One alert number for the person, on every screen (D14): the open plan alerts for their personas plus their unread notifications. The alert screen
// (/planning/alerts) lists exactly these two, the home summary counts them on the server the same way, and the badge shows the sum.
import * as React from "react";
import { notifications, planPreviews } from "../api.js";
import { useLive } from "./useLive.ts";

export interface AlertCount { plan: number; unread: number; total: number; planAllowed: boolean; unreadAllowed: boolean }

const REFRESH_MS = 60000;

export function useAlertCount(): AlertCount & { reload: () => void } {
  const [state, setState] = React.useState<AlertCount>({ plan: 0, unread: 0, total: 0, planAllowed: false, unreadAllowed: false });
  const load = React.useCallback(async () => {
    let plan = 0;
    let planAllowed = true;
    try { plan = Number((await planPreviews.alerts("open"))?.total ?? 0); } catch { planAllowed = false; }
    let unread = 0;
    let unreadAllowed = true;
    // the messages that only announce a plan alert are left out: the alert is counted itself
    try { unread = Number((await notifications.unreadCount("?exclude_object_type=plan_alert"))?.unread ?? 0); } catch { unreadAllowed = false; }
    setState({ plan, unread, total: plan + unread, planAllowed, unreadAllowed });
  }, []);
  React.useEffect(() => {
    void load();
    const t = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);
  useLive("alert.raised", () => void load());
  useLive("alert.cleared", () => void load());
  return { ...state, reload: () => void load() };
}
