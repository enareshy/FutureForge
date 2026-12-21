// The parts library on the web side: the built-in parts (shared/layout/library.json, the same file the server checks against) and the customer's own parts,
// read once from the server and kept for the session.
import { useEffect, useMemo, useState } from "react";
import builtIn from "../../../shared/layout/library.json";
import { layouts } from "../api.js";

export const CATEGORIES = builtIn.categories;
let loaded = null;

/** Forget the customer's parts (after one is added), so the next screen reads them again. */
export function refreshLibrary() { loaded = null; }

export function makeLookup(items) {
  const map = new Map(items.map((i) => [i.key, i]));
  return (key) => map.get(key) ?? null;
}

/** { items, lookup, status }: the built-in parts at once, the customer's own as soon as they are read. */
export function useLibrary() {
  const [items, setItems] = useState(() => (loaded?.items ?? builtIn.items));
  const [status, setStatus] = useState(loaded ? "ready" : "loading");
  useEffect(() => {
    let alive = true;
    (loaded ??= layouts.library().then((r) => ({ items: r.items?.length ? r.items : builtIn.items })).catch(() => ({ items: builtIn.items })))
      .then((r) => { if (alive) { setItems(r.items); setStatus("ready"); } });
    return () => { alive = false; };
  }, []);
  const lookup = useMemo(() => makeLookup(items), [items]);
  return { items, lookup, status, categories: CATEGORIES };
}

/** The small picture of a part in the library panel: the preview of its first model, or a swatch of its paint. */
export function partPicture(part) {
  const model = part.parts?.[0]?.model;
  if (part.custom || !model) return null;
  return `/models/previews/${model}.png`;
}
