// How many of my quotes are sent back (rejected quotes I made), for the Sales menu and the quote list's "Sent back to me" tab.
// Everyone asking with the same key shares one request: the key is the page visit (the router's location key), so the menu and
// the tab on one page, and React running an effect twice in development, cost one request; a new page or another tab asks again.
import { sales } from "../api.js";

let last: { key: string; promise: Promise<number> } | null = null;

export function sentBackCount(key: string): Promise<number> {
  if (last && last.key === key) return last.promise;
  const promise = Promise.resolve()
    .then(() => sales.list({ sent_back_to: "me", page_size: 1 }))
    .then((r: any) => Number(r?.total ?? 0));
  const mine = { key, promise };
  last = mine;
  // a failed request is not kept: the next asker tries again
  promise.catch(() => { if (last === mine) last = null; });
  return promise;
}

/** Forget the shared answer (a test starts from nothing). */
export function forgetSentBackCount() {
  last = null;
}
