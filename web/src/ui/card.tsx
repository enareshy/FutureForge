import * as React from "react";
import { cn } from "./cn.ts";

export const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(({ className, ...props }, ref) => (
  <div ref={ref} className={cn("rounded-ui border border-border bg-surface p-5 text-foreground shadow-sm", className)} {...props} />
));
Card.displayName = "Card";

export const CardTitle = ({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) => (
  <h3 className={cn("text-base font-semibold text-muted", className)} {...props} />
);

export const CardValue = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("text-4xl font-bold leading-tight tracking-tight", className)} {...props} />
);
