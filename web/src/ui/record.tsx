import * as React from "react";
import { cn } from "./cn.ts";

/** Where you are: Procurement / Purchase orders / PO-000042. An item with onClick goes back there; the last item is the current page. */
export function Breadcrumbs({ items }: { items: Array<{ label: string; onClick?: () => void }> }) {
  return (
    <nav aria-label="Breadcrumb" className="text-sm text-muted">
      <ol className="m-0 flex list-none flex-wrap items-center gap-1.5 p-0">
        {items.map((item, i) => {
          const last = i === items.length - 1;
          return (
            <li key={`${item.label}-${i}`} className="flex items-center gap-1.5">
              {item.onClick && !last ? (
                <button type="button" onClick={item.onClick} className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-accent hover:underline">
                  {item.label}
                </button>
              ) : (
                <span aria-current={last ? "page" : undefined} className={last ? "font-semibold text-foreground" : undefined}>{item.label}</span>
              )}
              {last ? null : <span aria-hidden="true">/</span>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** The top of a record: its name, its status, one line of facts, and the actions that move it on. */
export function RecordHeader({ title, status, meta, actions, children }: { title: React.ReactNode; status?: React.ReactNode; meta?: React.ReactNode; actions?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <header className="flex flex-col gap-3 rounded-ui border border-border bg-surface p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="m-0 text-2xl font-bold tracking-tight">{title}</h1>
            {status}
          </div>
          {meta ? <div className="text-sm text-muted">{meta}</div> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {children}
    </header>
  );
}

/** A titled block of a screen. */
export function Section({ title, actions, children, className, ...props }: { title?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string } & Omit<React.HTMLAttributes<HTMLElement>, "title">) {
  return (
    <section className={cn("flex flex-col gap-3 rounded-ui border border-border bg-surface p-5", className)} {...props}>
      {title || actions ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {title ? <h2 className="m-0 text-base font-semibold">{title}</h2> : <span />}
          {actions}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** Label and value pairs, in a grid. A value that is empty shows a dash, so the layout never jumps. */
export function KeyValues({ items, columns = 2 }: { items: Array<{ label: string; value: React.ReactNode }>; columns?: 1 | 2 | 3 }) {
  return (
    <dl className={cn("m-0 grid gap-x-4 gap-y-3", columns === 1 ? "grid-cols-1" : columns === 2 ? "grid-cols-2" : "grid-cols-3")}>
      {items.map((item) => (
        <div key={item.label} className="min-w-0">
          <dt className="text-xs font-semibold text-muted">{item.label}</dt>
          <dd className="m-0 break-words text-sm font-semibold">{item.value === null || item.value === undefined || item.value === "" ? "—" : item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export type StepState = "done" | "current" | "todo";

/** How far a record has come: Created, Approved, Sent... Done steps carry a tick and the word "done" for screen readers, so colour is never the only sign; the
 *  highlighted step is the one it waits for, and says "Next" (a draft is not approved yet). */
export function Steps({ steps, label }: { steps: Array<{ label: string; state: StepState; hint?: string }>; label: string }) {
  return (
    <ol aria-label={label} className="m-0 flex list-none flex-wrap gap-x-5 gap-y-2 p-0">
      {steps.map((step, i) => (
        <li key={step.label} aria-current={step.state === "current" ? "step" : undefined} className={cn("flex items-center gap-2 text-sm font-semibold", step.state === "todo" ? "text-muted" : "text-foreground")}>
          <span
            aria-hidden="true"
            className={cn(
              "flex h-6 w-6 items-center justify-center rounded-full text-xs",
              step.state === "done" ? "bg-ok text-white" : step.state === "current" ? "bg-accent text-accent-foreground" : "border border-border bg-surface-2 text-muted"
            )}
          >
            {step.state === "done" ? "✓" : i + 1}
          </span>
          <span>
            {step.label}
            {step.state === "done" ? <span className="sr-only"> (done)</span> : null}
            {step.hint ? <span className="block text-xs font-normal text-muted">{step.hint}</span> : step.state === "current" ? <span className="block text-xs font-normal text-muted">Next</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}
