import * as React from "react";
import { cn } from "./cn.ts";

/**
 * The surface of a new screen. In the simple shell it already sits on the design system's background; inside the older full menu it brings its own, so
 * a new screen reads the same wherever it is opened.
 */
export function Page({ title, actions, children, className }: { title: string; actions?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("mx-auto flex w-full max-w-6xl flex-col gap-5 rounded-ui bg-background p-4 text-foreground 2xl:max-w-[1500px]", className)} data-ui-page>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-bold tracking-tight">{title}</h1>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </header>
      {children}
    </div>
  );
}
