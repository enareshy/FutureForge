import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { cn } from "./cn.ts";

/**
 * A panel that slides in over the right edge of the screen: a quick look at a record without leaving the list. It never takes room from the page
 * under it, so it shows the same on any width (a column beside a list falls below it, out of sight, on a narrow window).
 *
 * Not modal: the list stays usable, so choosing another row changes what the panel shows. Escape or the close button closes it.
 */
export function Drawer({ open, onClose, title, children, className }: { open: boolean; onClose: () => void; title: string; children: React.ReactNode; className?: string }) {
  return (
    <Dialog.Root open={open} onOpenChange={(o) => (o ? null : onClose())} modal={false}>
      <Dialog.Portal>
        <Dialog.Content
          aria-describedby={undefined}
          onInteractOutside={(e) => e.preventDefault()}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className={cn(
            "ui-shell fixed top-0 right-0 bottom-0 z-40 flex w-[min(420px,100vw)] flex-col gap-4 overflow-auto border-l border-border bg-surface p-5 text-foreground shadow-2xl",
            className
          )}
        >
          <div className="flex items-start justify-between gap-2">
            <Dialog.Title className="m-0 text-lg font-bold">{title}</Dialog.Title>
            <Dialog.Close aria-label="Close preview" className="h-9 w-9 cursor-pointer rounded-ui border border-border bg-surface text-lg leading-none text-muted hover:bg-surface-2 hover:text-foreground">
              ×
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
