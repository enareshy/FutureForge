import * as React from "react";
import { cn } from "./cn.ts";

/**
 * The surface of a new screen. In the simple shell it already sits on the design system's background; inside the older full menu it brings its own, so
 * a new screen reads the same wherever it is opened. A screen that draws its own heading (a record, a form) leaves out `title`.
 * Older building blocks placed inside (the shared DataTable, `.btn`, plain tables and fields) take the new look here: see theme.css.
 */
export function Page({ title, subtitle, actions, children, className }: { title?: string; subtitle?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("mx-auto flex w-full max-w-6xl flex-col gap-5 rounded-ui bg-background p-4 text-foreground 2xl:max-w-[1500px]", className)} data-ui-page>
      {title || actions ? (
        <header className="flex flex-wrap items-end justify-between gap-3">
          {title ? (
            <div>
              <h1 className="m-0 text-2xl font-semibold">{title}</h1>
              {subtitle ? <p className="m-0 mt-1 text-sm text-muted">{subtitle}</p> : null}
            </div>
          ) : <span />}
          {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
        </header>
      ) : null}
      {children}
    </div>
  );
}
