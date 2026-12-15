import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./cn.ts";

const badgeVariants = cva("inline-flex items-center rounded-full px-3 py-1 text-sm font-semibold", {
  variants: {
    tone: {
      neutral: "bg-surface-2 text-foreground",
      attention: "bg-warn/20 text-warn",
      alert: "bg-danger/15 text-danger",
      good: "bg-ok/15 text-ok",
    },
  },
  defaultVariants: { tone: "neutral" },
});

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export const Badge = ({ className, tone, ...props }: BadgeProps) => <span className={cn(badgeVariants({ tone }), className)} {...props} />;
