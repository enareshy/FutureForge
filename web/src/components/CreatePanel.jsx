import React, { useState } from "react";
import { Button, Drawer } from "../ui/index.ts";

// A form for making something new, kept out of the way of the list: a button that opens the form in a side panel.
// The form's own fields, buttons and messages stay as they are; the panel closes with its Close button or Escape.
export default function CreatePanel({ title, label, children, wide = false }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="mb-3 flex justify-end">
        <Button onClick={() => setOpen(true)}>{label || title}</Button>
      </div>
      <Drawer open={open} onClose={() => setOpen(false)} title={title} className={`legacy-surface ${wide ? "w-[min(640px,100vw)]" : "w-[min(520px,100vw)]"}`}>
        <section aria-label={title} className="flex flex-col gap-3">
          {children}
        </section>
      </Drawer>
    </>
  );
}
