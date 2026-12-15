import { useCallback, useEffect, useState } from "react";

export type Theme = "light" | "dark";
const KEY = "ff.theme";

const preferred = (): Theme => {
  try {
    const saved = window.localStorage.getItem(KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch { /* storage may be blocked */ }
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

/** Light or dark, remembered per browser; it sets data-theme on the page, which the CSS variables follow. */
export function useTheme(): { theme: Theme; setTheme: (t: Theme) => void; toggle: () => void } {
  const [theme, set] = useState<Theme>(preferred);
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);
  const setTheme = useCallback((t: Theme) => {
    set(t);
    try { window.localStorage.setItem(KEY, t); } catch { /* ignore */ }
  }, []);
  return { theme, setTheme, toggle: () => setTheme(theme === "dark" ? "light" : "dark") };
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
