import * as React from "react";
import { cn } from "./cn.ts";

type Tone = "good" | "info" | "attention" | "alert";

const TONES: Record<Tone, string> = {
  good: "border-ok/40 bg-ok/10",
  info: "border-accent/40 bg-accent/10",
  attention: "border-warn/50 bg-warn/10",
  alert: "border-danger/50 bg-danger/10",
};

/**
 * A message across the top of a screen: what just happened (good), something to know (info, attention) or what went wrong (alert).
 * An alert is announced at once (role="alert"); the others politely (role="status").
 */
export function Banner({ tone = "good", title, children, onClose, className, ...props }: { tone?: Tone; title?: React.ReactNode; children?: React.ReactNode; onClose?: () => void; className?: string } & Omit<React.HTMLAttributes<HTMLDivElement>, "title">) {
  return (
    <div role={tone === "alert" ? "alert" : "status"} className={cn("flex items-start gap-3 rounded-ui border px-4 py-3 text-sm text-foreground", TONES[tone], className)} {...props}>
      <div className="min-w-0 flex-1">
        {title ? <div className="font-semibold">{title}</div> : null}
        {children}
      </div>
      {onClose ? (
        <button type="button" onClick={onClose} aria-label="Dismiss" className="cursor-pointer rounded border-0 bg-transparent px-1 text-base leading-none text-muted hover:text-foreground">
          ×
        </button>
      ) : null}
    </div>
  );
}

/** What just happened, shown for a while and then gone: `show("Order saved")`. Errors are not notices: they stay until dismissed or fixed. */
export function useNotice(timeout = 8000) {
  const [notice, setNotice] = React.useState<string | null>(null);
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const show = React.useCallback(
    (text: string) => {
      setNotice(text || null);
      clearTimeout(timer.current);
      if (text && timeout) timer.current = setTimeout(() => setNotice(null), timeout);
    },
    [timeout]
  );
  const clear = React.useCallback(() => setNotice(null), []);
  React.useEffect(() => () => clearTimeout(timer.current), []);
  return { notice, show, clear };
}
