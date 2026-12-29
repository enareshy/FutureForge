// useLive(topic, handler): the browser's side of GET /api/live (server-sent events). One connection is shared by every component; it carries the sign-in
// as a header (so the token is never in an address) and comes back by itself after a break, on a laptop, a tablet or a phone.
import * as React from "react";
import { getToken } from "../api.js";

type Handler = (data: any) => void;
const listeners = new Map<string, Set<Handler>>();
let users = 0;
let controller: AbortController | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function dispatch(topic: string, data: unknown) {
  for (const fn of [...(listeners.get(topic) ?? [])]) { try { fn(data); } catch { /* a listener never stops the others */ } }
  for (const fn of [...(listeners.get("*") ?? [])]) { try { fn({ topic, ...(data as object) }); } catch { /* same */ } }
}

// Each connection keeps its own controller. When screens close and open again quickly (sign-in, sign-out, a view switch), an old connection that ends
// late must neither forget the new one nor start a second one: either left a stream open for good, and a browser allows only six to one server, so
// after a few sign-ins nothing else (not even signing in or out) got through.
async function connect() {
  const token = getToken();
  if (!token || users === 0 || controller || typeof fetch === "undefined") return;
  const mine = new AbortController();
  controller = mine;
  try {
    const res = await fetch("/api/live", { headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" }, signal: mine.signal });
    if (!res.ok || !res.body) throw new Error(`live ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const name = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (name && data && name !== "ready") { try { dispatch(name, JSON.parse(data)); } catch { /* a broken message is skipped */ } }
      }
    }
  } catch {
    /* fall through to the retry */
  }
  if (controller !== mine) return; // closed on purpose, and perhaps already replaced: nothing more to do
  controller = null;
  if (users > 0 && !timer) timer = setTimeout(() => { timer = null; void connect(); }, 3000);
}

function acquire() {
  users += 1;
  if (users === 1) void connect();
}
function release() {
  users -= 1;
  if (users === 0) {
    controller?.abort();
    controller = null;
    if (timer) { clearTimeout(timer); timer = null; }
  }
}

/** Shop floor progress (D7): an operation started, was finished or is blocked. The page that shows the floor reloads when it hears one. */
export function useFloorLive(handler: Handler) {
  useLive("operation.started", handler);
  useLive("operation.done", handler);
  useLive("operation.blocked", handler);
}

/** Call `handler` with each message of `topic` ("*" for every topic) while the component is on screen. */
export function useLive(topic: string, handler: Handler) {
  const latest = React.useRef(handler);
  latest.current = handler;
  React.useEffect(() => {
    const fn: Handler = (d) => latest.current(d);
    if (!listeners.has(topic)) listeners.set(topic, new Set());
    listeners.get(topic)!.add(fn);
    acquire();
    return () => { listeners.get(topic)?.delete(fn); release(); };
  }, [topic]);
}
