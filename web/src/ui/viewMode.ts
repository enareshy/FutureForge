import { useCallback, useEffect, useState } from "react";

/**
 * The two ways to see the console, chosen by each person (default: factory).
 *   factory  the game-first UI: the 3D factory as home, quests, the persona's short menu and the game look (D14 to D23)
 *   classic  the full sidebar menu with every section, the persona's home cards, and the light and dark themes (#192)
 * Remembered per person in this browser, like the theme.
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

export function useViewMode(userId: string | number | null | undefined): { mode: ViewMode; setMode: (m: ViewMode) => void } {
  const [mode, set] = useState<ViewMode>(() => readViewMode(userId));
  useEffect(() => { set(readViewMode(userId)); }, [userId]);
  const setMode = useCallback((m: ViewMode) => {
    set(m);
    try { window.localStorage.setItem(keyFor(userId), m); } catch { /* ignore */ }
  }, [userId]);
  return { mode, setMode };
}
