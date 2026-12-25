import { useCallback, useEffect, useState } from "react";

/** light and dark (the D2 design system) and game (00b rule 8: the default for persona users). */
export type Theme = "light" | "dark" | "game";
const KEY = "ff.theme";
const THEMES: Theme[] = ["light", "dark", "game"];

/** The game theme's tokens (theme.css [data-theme="game"]), for code that draws (the 3D world, the helper avatars). */
export const GAME_TOKENS = {
  ground: "#0B1426", panel: "#0F1B33", surface: "#13213A", line: "#23365A", text: "#F1F5F9", muted: "#CBD5E1",
  accent: "#4F8CFF", gold: "#F5B83D", ok: "#34D399", attention: "#FBBF24", alert: "#F87171",
} as const;

const preferred = (fallback?: Theme, key: string = KEY, allowed: Theme[] = THEMES): Theme => {
  try {
    const saved = window.localStorage.getItem(key) as Theme | null;
    if (saved && allowed.includes(saved)) return saved;
  } catch { /* storage may be blocked */ }
  if (fallback) return fallback;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

/**
 * The page's theme, remembered per browser; it sets data-theme on the page, which the CSS variables follow. `fallback` is the theme when the person has
 * not chosen one (the persona shell passes "game"). `toggle` switches between the default and light, so light always stays a choice.
 * `key` keeps a separate choice: the classic view (viewMode.ts) remembers its own light or dark, and never takes the game look.
 */
export function useTheme(fallback?: Theme, key: string = KEY): { theme: Theme; setTheme: (t: Theme) => void; toggle: () => void } {
  const allowed: Theme[] = key === KEY ? THEMES : ["light", "dark"];
  const [theme, set] = useState<Theme>(() => preferred(fallback, key, allowed));
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);
  const setTheme = useCallback((t: Theme) => {
    set(t);
    try { window.localStorage.setItem(key, t); } catch { /* ignore */ }
  }, [key]);
  const other: Theme = fallback === "game" ? "game" : "dark";
  return { theme, setTheme, toggle: () => setTheme(theme === "light" ? other : "light") };
}

/** Text colour that reads on a customer's colour (#rrggbb). */
export function readableOn(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 150 ? "#0b1020" : "#ffffff";
}

/** The style that gives a screen the customer's colour. */
export function brandStyle(accent: string | undefined): Record<string, string> {
  return accent && /^#[0-9a-f]{6}$/i.test(accent) ? { "--ui-accent": accent, "--ui-ring": accent, "--ui-accent-fg": readableOn(accent) } : {};
}
