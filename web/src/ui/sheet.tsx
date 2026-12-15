import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { cn } from "./cn.ts";

/** A panel that slides in from the bottom (the phone's "More" and menu): Radix Dialog underneath, so it traps focus and closes on Escape. */
export const Sheet = Dialog.Root;
export const SheetTrigger = Dialog.Trigger;
export const SheetClose = Dialog.Close;

export const SheetContent = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof Dialog.Content> & { title: string }>(
  ({ className, children, title, ...props }, ref) => (
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
      <Dialog.Content
        ref={ref}
        aria-describedby={undefined}
        className={cn("fixed inset-x-0 bottom-0 z-50 max-h-[80%] overflow-auto rounded-t-ui border border-border bg-surface p-5 pb-8 text-foreground", className)}
        {...props}
      >
        <Dialog.Title className="mb-3 text-lg font-semibold">{title}</Dialog.Title>
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  )
);
SheetContent.displayName = "SheetContent";
