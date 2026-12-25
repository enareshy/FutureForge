import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./cn.ts";

const badgeVariants = cva("inline-flex items-center rounded-full font-semibold", {
  variants: {
    tone: {
      neutral: "bg-surface-2 text-foreground",
      info: "bg-accent/10 text-accent",
      attention: "bg-warn/20 text-warn",
      alert: "bg-danger/15 text-danger",
      good: "bg-ok/15 text-ok",
    },
    size: { default: "px-3 py-1 text-sm", small: "px-2.5 py-0.5 text-xs" },
  },
  defaultVariants: { tone: "neutral", size: "default" },
});

export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>;

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export const Badge = ({ className, tone, size, ...props }: BadgeProps) => <span className={cn(badgeVariants({ tone, size }), className)} {...props} />;

/**
 * The tone of a record's status, from the kind of status it is. Statuses are the customer's own (their names change), but every status has a
 * kind from the workflow engine: start, working, decision, done or closed-negative. The colour follows the kind, so it means the same on every screen.
 */
export function toneForStatusKind(kind?: string | null): BadgeTone {
  switch (kind) {
    case "decision": return "attention";
    case "working": return "info";
    case "done": return "good";
    case "closed-negative": return "alert";
    default: return "neutral";
  }
}
