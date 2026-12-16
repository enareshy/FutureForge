import * as React from "react";
import { cn } from "./cn.ts";

const base = "w-full rounded-ui border border-border bg-surface px-3 text-foreground placeholder:text-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-60";

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(({ className, ...props }, ref) => (
  <input ref={ref} className={cn(base, "h-11 text-base", className)} {...props} />
));
Input.displayName = "Input";

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(({ className, ...props }, ref) => (
  <select ref={ref} className={cn(base, "h-11 text-base", className)} {...props} />
));
Select.displayName = "Select";

export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...props }, ref) => (
  <textarea ref={ref} className={cn(base, "min-h-20 py-2 text-base", className)} {...props} />
));
Textarea.displayName = "Textarea";

/** A label over a control (and an optional hint under it), linked for screen readers and for a tap on the label. */
export function Field({ label, hint, children, className }: { label: string; hint?: string; children: React.ReactElement; className?: string }) {
  const id = React.useId();
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="text-sm font-semibold text-muted">{label}</label>
      {React.cloneElement(children, { id } as any)}
      {hint ? <p className="text-sm text-muted">{hint}</p> : null}
    </div>
  );
}
