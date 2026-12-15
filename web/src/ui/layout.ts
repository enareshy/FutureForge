import { useEffect, useState } from "react";

/** The three ways the shell lays itself out, designed laptop first (1366 and 1920 wide), then adapted. */
export type Layout = "laptop" | "tablet" | "phone";

/** Widths (px) where the layout changes: below `phone` is a phone, below `tablet` a tablet, from `tablet` up a laptop. */
export const BREAKPOINTS = { phone: 640, tablet: 1100 } as const;

export function layoutFor(width: number): Layout {
  if (width < BREAKPOINTS.phone) return "phone";
  if (width < BREAKPOINTS.tablet) return "tablet";
  return "laptop";
}

/** The current layout, following the window as it is resized or turned. */
export function useLayout(): Layout {
  const read = () => layoutFor(typeof window === "undefined" ? 1366 : window.innerWidth);
  const [layout, setLayout] = useState<Layout>(read);
  useEffect(() => {
    const on = () => setLayout(read());
    window.addEventListener("resize", on);
    window.addEventListener("orientationchange", on);
    on();
    return () => {
      window.removeEventListener("resize", on);
      window.removeEventListener("orientationchange", on);
    };
  }, []);
  return layout;
}
