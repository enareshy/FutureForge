import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useNavigate } from "react-router-dom";
import { cn } from "./cn.ts";

export type PaletteItem = { to: string; label: string; group?: string };

/** Ctrl+K (or ⌘K) from anywhere: type a few letters of a screen's name and press Enter to go there. */
export function CommandPalette({ items }: { items: PaletteItem[] }) {
  const [open, setOpen] = React.useState(false);
  const [text, setText] = React.useState("");
  const [active, setActive] = React.useState(0);
  const navigate = useNavigate();

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const found = React.useMemo(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const seen = new Set<string>();
    return items.filter((item) => {
      if (seen.has(item.to)) return false;
      const hay = `${item.label} ${item.group || ""}`.toLowerCase();
      const hit = words.every((w) => hay.includes(w));
      if (hit) seen.add(item.to);
      return hit;
    }).slice(0, 12);
  }, [items, text]);

  React.useEffect(() => setActive(0), [text]);

  const go = (item: PaletteItem | undefined) => {
    if (!item) return;
    setOpen(false);
    setText("");
    navigate(item.to);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-ui border border-solid border-border bg-surface-2 px-3 py-2 text-left text-sm text-muted hover:text-foreground"
      >
        <span>Go to…</span>
        <kbd className="rounded border border-solid border-border bg-surface px-1.5 text-xs">Ctrl K</kbd>
      </button>
      <Dialog.Root open={open} onOpenChange={(o) => { setOpen(o); if (!o) setText(""); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
          <Dialog.Content
            aria-describedby={undefined}
            className="ui-shell fixed left-1/2 top-[12vh] z-50 w-[min(560px,92vw)] -translate-x-1/2 overflow-hidden rounded-ui border border-solid border-border bg-surface text-foreground shadow-2xl"
          >
            <Dialog.Title className="sr-only">Go to a screen</Dialog.Title>
            <input
              autoFocus
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(a + 1, found.length - 1)); }
                if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
                if (e.key === "Enter") { e.preventDefault(); go(found[active]); }
              }}
              placeholder="Type a screen, for example orders or inspections"
              aria-label="Screen to open"
              role="combobox"
              aria-expanded="true"
              aria-controls="palette-list"
              aria-activedescendant={found[active] ? `palette-${active}` : undefined}
              className="w-full border-0 border-b border-solid border-border bg-surface px-4 py-3.5 text-base text-foreground outline-none"
            />
            <ul id="palette-list" role="listbox" aria-label="Screens" className="m-0 max-h-[50vh] list-none overflow-auto p-2">
              {found.length ? found.map((item, i) => (
                <li
                  key={item.to}
                  id={`palette-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => go(item)}
                  className={cn("flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm", i === active && "bg-accent/10 text-accent")}
                >
                  <span className="font-medium">{item.label}</span>
                  {item.group ? <span className="text-xs text-muted">{item.group}</span> : null}
                </li>
              )) : <li className="px-3 py-6 text-center text-sm text-muted">No screen matches “{text}”</li>}
            </ul>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
