import * as React from "react";
import { cn } from "./cn.ts";
import { buttonVariants } from "./button.tsx";

/**
 * The ready-made ways of looking at a list (My orders, Late, Waiting for me...), as chips above it. They are tabs of the one list, so the list
 * below is their panel; the chosen one is kept in the address so a bookmark or the back button returns to it.
 */
/** Tabs for saved views. A view may carry a count (shown when above zero) and how to read it aloud, such as "2 quotes". */
export function SavedViews({ views, value, onChange, label = "Saved views" }: { views: Array<{ key: string; label: string; count?: number; countLabel?: string }>; value: string; onChange: (key: string) => void; label?: string }) {
  return (
    <div role="tablist" aria-label={label} className="flex flex-wrap gap-2">
      {views.map((v) => {
        const on = v.key === value;
        const counted = (v.count ?? 0) > 0;
        return (
          <button
            key={v.key}
            type="button"
            role="tab"
            aria-selected={on}
            aria-label={counted ? `${v.label}, ${v.countLabel ?? v.count}` : undefined}
            onClick={() => onChange(v.key)}
            className={cn(
              "h-9 cursor-pointer rounded-full border px-4 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              on ? "border-accent bg-accent text-accent-foreground" : "border-border bg-surface text-foreground hover:bg-surface-2"
            )}
          >
            {v.label}
            {counted ? <span aria-hidden="true" className={cn("ml-2 inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs", on ? "bg-accent-foreground text-accent" : "bg-danger text-danger-foreground")}>{v.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/** A button that opens a short list of choices under it ("Create from ▾"). Closes on a choice, on Escape and when focus leaves it. */
export function MenuButton({ label, items, variantClass = buttonVariants({ variant: "secondary", size: "small" }) }: { label: string; items: Array<{ label: string; hint?: string; onSelect: () => void }>; variantClass?: string }) {
  const [open, setOpen] = React.useState(false);
  const id = React.useId();
  const wrap = React.useRef<HTMLDivElement>(null);
  return (
    <div
      ref={wrap}
      className="relative"
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
      }}
      onBlur={(e) => {
        if (!wrap.current?.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      <button type="button" aria-haspopup="true" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)} className={variantClass}>
        {label} <span aria-hidden="true">▾</span>
      </button>
      {open ? (
        <div id={id} className="absolute top-full right-0 z-30 mt-1 flex w-72 flex-col rounded-ui border border-border bg-surface p-1 shadow-lg">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              className="flex cursor-pointer flex-col items-start gap-0.5 rounded-md border-0 bg-transparent px-3 py-2 text-left text-foreground hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="text-sm font-semibold">{item.label}</span>
              {item.hint ? <span className="text-xs text-muted">{item.hint}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
