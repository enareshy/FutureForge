// How many quotes are sent back, for the Sales menu, the quote list's tabs and (from the server) the Sales office: to me (to_me: mine to change), and,
// for the Sales head (the approval right), every quote sent back and still waiting for changes (waiting; null for anyone else).
// Everyone asking with the same key shares one request: the key is the page visit (the router's location key), so the menu and the list's tabs on one
// page, and React running an effect twice in development, cost one request; a new page or another tab asks again.
import { sales } from "../api.js";

export interface SentBackCounts { to_me: number; waiting: number | null }
let last: { key: string; promise: Promise<SentBackCounts> } | null = null;

export function sentBackCounts(key: string): Promise<SentBackCounts> {
  if (last && last.key === key) return last.promise;
  const promise = Promise.resolve()
    .then(() => sales.sentBackCounts())
    .then((r: any): SentBackCounts => ({ to_me: Number(r?.to_me ?? 0), waiting: r?.waiting == null ? null : Number(r.waiting) }));
  const mine = { key, promise };
  last = mine;
  // a failed request is not kept: the next asker tries again
  promise.catch(() => { if (last === mine) last = null; });
  return promise;
}

/** What the Sales menu shows: the Sales head sees what waits for changes, everyone else what is sent back to them. */
export function menuCount(c: SentBackCounts | null): { n: number; words: string } {
  if (!c) return { n: 0, words: "" };
  if (c.waiting != null) return { n: c.waiting, words: `${c.waiting} ${c.waiting === 1 ? "quote" : "quotes"} sent back, waiting for changes` };
  return { n: c.to_me, words: `${c.to_me} ${c.to_me === 1 ? "quote" : "quotes"} sent back to you` };
}

/** Forget the shared answer (a test starts from nothing). */
export function forgetSentBackCount() {
  last = null;
}
