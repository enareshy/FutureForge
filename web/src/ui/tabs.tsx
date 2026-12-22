import * as React from "react";
import * as T from "@radix-ui/react-tabs";
import { cn } from "./cn.ts";

/** Sections of one record (Lines, Receiving, Amendments...): Radix Tabs, so arrow keys move between them and screen readers hear "tab 2 of 4". */
export const Tabs = T.Root;

export const TabsList = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof T.List>>(({ className, ...props }, ref) => (
  <T.List ref={ref} className={cn("flex flex-wrap gap-1 border-b border-border", className)} {...props} />
));
TabsList.displayName = "TabsList";

export const TabsTrigger = React.forwardRef<HTMLButtonElement, React.ComponentPropsWithoutRef<typeof T.Trigger>>(({ className, ...props }, ref) => (
  <T.Trigger
    ref={ref}
    className={cn(
      "-mb-px h-10 cursor-pointer border-0 border-b-2 border-solid border-transparent bg-transparent px-3 text-sm font-semibold text-muted transition-colors hover:text-foreground",
      "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=active]:border-accent data-[state=active]:text-foreground",
      className
    )}
    {...props}
  />
));
TabsTrigger.displayName = "TabsTrigger";

export const TabsContent = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof T.Content>>(({ className, ...props }, ref) => (
  <T.Content ref={ref} className={cn("flex flex-col gap-4 pt-4 focus-visible:outline-2 focus-visible:outline-ring", className)} {...props} />
));
TabsContent.displayName = "TabsContent";
