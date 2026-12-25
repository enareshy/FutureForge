import { useCallback, useEffect, useState } from "react";

/**
 * The two ways to see the console, chosen by each person (default: factory).
 *   factory  the game-first UI: the 3D factory as home, quests, the persona's short menu and the game look (D14 to D23)
 *   classic  the full sidebar menu with every section, the persona's home cards, and the light and dark themes (#192)
 * Kept on the server per person (the shell response's view_mode; PUT /api/personas/view-mode), so it follows the person to any device. The browser keeps a
 * copy only so the first screen opens in the right view before the server answers; the server's answer wins.
 */
export type ViewMode = "factory" | "classic";
export const DEFAULT_VIEW_MODE: ViewMode = "factory";
const keyFor = (userId: string | number | null | undefined) => `ff.viewMode.${userId ?? "anyone"}`;

export function readViewMode(userId: string | number | null | undefined): ViewMode {
  try {
    const saved = window.localStorage.getItem(keyFor(userId));
    if (saved === "factory" || saved === "classic") return saved;
  } catch { /* storage may be blocked */ }
  return DEFAULT_VIEW_MODE;
}

const remember = (userId: string | number | null | undefined, m: ViewMode) => {
  try { window.localStorage.setItem(keyFor(userId), m); } catch { /* ignore */ }
};

/**
 * `server` is the choice the server returned (undefined until it answers, or from an older server without it); `save` stores a new choice there. A failed
 * save keeps the new view on this device and leaves the server's copy as it was.
 */
export function useViewMode(
  userId: string | number | null | undefined,
  { server, save }: { server?: string | null; save?: (m: ViewMode) => unknown } = {}
): { mode: ViewMode; setMode: (m: ViewMode) => void } {
  const [mode, set] = useState<ViewMode>(() => readViewMode(userId));
  useEffect(() => { set(readViewMode(userId)); }, [userId]);
  useEffect(() => {
    if (server !== "factory" && server !== "classic") return;
    set(server);
    remember(userId, server);
  }, [server, userId]);
  const setMode = useCallback((m: ViewMode) => {
    set(m);
    remember(userId, m);
    try { Promise.resolve(save?.(m)).catch(() => {}); } catch { /* the view still changes here */ }
  }, [userId, save]);
  return { mode, setMode };
}
