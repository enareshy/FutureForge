// Live updates (D5): a PostgreSQL LISTEN/NOTIFY bridge from the outbox to the server and to the browsers.
// Every event written to event_outbox is announced on the channel ff_live when its transaction commits (trigger plan_live_notify). One connection per
// server listens, reads the event and hands it to whoever subscribed in this process: the plan watcher, and the server-sent-events endpoint GET /api/live.
// The browser only ever gets a short, curated set of topics, for its own customer, and (for alerts) only when one of its personas is concerned.
import { EventEmitter } from "node:events";
import pg from "pg";
import { poolFor, queryAllAsync, queryOneAsync } from "../../db-async.js";

type Db = any;
export interface LiveEvent { id: number; tenant: number; type: string; payload: Record<string, any> }

/** What a browser may hear, by the event that carries it. */
export const TOPICS: Record<string, string> = {
  PlanAlertRaised: "alert.raised",
  PlanAlertCleared: "alert.cleared",
  PlanPreviewReady: "preview.ready",
  PlanCommitted: "plan.committed",
  ProcStockReceived: "stock.received",
  MesResourceStatusChanged: "machine.state",
  MesStockMoved: "stock.moved",
  MesMaterialIssued: "stock.moved",
  MesOperationStarted: "operation.started",
  MesOperationDone: "operation.done",
  MesOperationBlocked: "operation.blocked",
};

/**
 * The events that can change what waits for a person (D15): plan alerts, tasks and approvals, purchase requests and orders, receipts and inspections,
 * work orders and operations, quality, quotes, and the game's own quest snoozes. Any of them sends the browser a bare "quest.changed" (no record data,
 * only a hint to reload the quest log, which reads every source again with the person's own permissions). At most one per second per connection.
 */
export const QUEST_SOURCES = /^(PlanAlert|Proc|MesWorkOrder|MesOperation|MesMaterial|MesDispatch|MesService|Workflow|workflow|Lifecycle|lifecycle|Change|change|Quality|quality|Mfq|mfq|Sales|sales|Notification|notification|GameQuestSnoozed)/;
const QUEST_THROTTLE_MS = 1000;

const CHANNEL = "ff_live";
const bus = new EventEmitter();
bus.setMaxListeners(0);

const quote = (name: string) => `"${String(name).replace(/"/g, '""')}"`;
const parse = (v: unknown): any => { if (typeof v !== "string") return v ?? {}; try { return JSON.parse(v); } catch { return {}; } };

/** The event as the outbox holds it: the payload may sit at the top or inside a `payload` of its own. */
function flatten(raw: any) {
  const top = parse(raw);
  const inner = top && typeof top.payload === "object" && top.payload !== null ? top.payload : {};
  return { ...top, ...inner };
}

/** Subscribe in this process to every outbox event as it commits. Returns the unsubscribe. */
export function onLive(fn: (e: LiveEvent) => void): () => void {
  bus.on("event", fn);
  return () => bus.off("event", fn);
}

/** Start the bridge for a database (once). It reconnects by itself, and stops when the database handle is closed. */
export function startLive(db: Db): void {
  if (db.__live || process.env.LIVE_DISABLED === "1") return;
  const state: { client: pg.Client | null; stopped: boolean; timer: NodeJS.Timeout | null } = { client: null, stopped: false, timer: null };
  db.__live = state;

  const connect = async () => {
    if (state.stopped) return;
    poolFor(db); // makes sure a test clone exists before it is listened to
    const c = db.__config;
    if (!c) return;
    const client = new pg.Client({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database, ssl: c.ssl, application_name: "helix-live", options: `-c search_path=${quote(db.__schema || "public")} -c timezone=UTC` });
    client.on("error", () => retry());
    client.on("end", () => retry());
    client.on("notification", (m) => {
      if (m.channel !== CHANNEL || !m.payload) return;
      void deliver(db, parse(m.payload));
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
      (client as any).connection?.stream?.unref?.();
      state.client = client;
    } catch {
      client.end().catch(() => undefined);
      retry();
    }
  };
  const retry = () => {
    if (state.stopped || state.timer) return;
    state.client = null;
    state.timer = setTimeout(() => { state.timer = null; void connect(); }, 2000);
    state.timer.unref?.();
  };
  void connect();

  const close = db.close.bind(db);
  db.close = async () => {
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    const client = state.client;
    state.client = null;
    if (client) await client.end().catch(() => undefined);
    db.__live = null;
    db.close = close;
    return close();
  };
}

async function deliver(db: Db, note: { id?: number; tenant?: number | null; type?: string }) {
  if (!note?.id || !note.type) return;
  try {
    const row = await queryOneAsync(db, "SELECT payload_json FROM event_outbox WHERE id = ?", [note.id]);
    bus.emit("event", { id: Number(note.id), tenant: Number(note.tenant ?? 0), type: String(note.type), payload: flatten(row?.payload_json) } satisfies LiveEvent);
  } catch {
    /* an event that cannot be read is not delivered; the outbox still holds it */
  }
}

/** The personas a person belongs to. */
async function personasOf(db: Db, tenant: number, userId: number): Promise<Set<number>> {
  const rows = await queryAllAsync(db, "SELECT p.id FROM personas p JOIN group_members gm ON gm.group_id = p.group_id WHERE p.tenant_id = ? AND gm.user_id = ?", [tenant, userId]);
  return new Set(rows.map((r: any) => Number(r.id)));
}

/** Server-sent events for the signed-in person: GET /api/live?topics=alert.raised,alert.cleared (all topics when none are named). */
export function liveHandler(db: Db) {
  return async (req: any, res: any) => {
    const tenant = Number(req.tenantId || 0);
    const userId = Number(req.user?.id ?? req.actor?.id ?? 0);
    if (!tenant || !userId) { res.status(409).json({ error: "Select a customer before listening for live updates" }); return; }
    const wanted = new Set(String(req.query.topics ?? "").split(",").map((t) => t.trim()).filter(Boolean));
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write("retry: 3000\n\n");
    res.write(`event: ready\ndata: {}\n\n`);
    let mine = await personasOf(db, tenant, userId);
    const refresh = setInterval(() => { personasOf(db, tenant, userId).then((s) => { mine = s; }).catch(() => undefined); }, 30000);
    const ping = setInterval(() => res.write(": ping\n\n"), 15000);
    let questTimer: ReturnType<typeof setTimeout> | null = null;
    const questChanged = () => {
      if (questTimer) return;
      questTimer = setTimeout(() => { questTimer = null; res.write(`event: quest.changed\ndata: ${JSON.stringify({ topic: "quest.changed", at: new Date().toISOString() })}\n\n`); }, QUEST_THROTTLE_MS);
    };
    const off = onLive((e) => {
      if (e.tenant !== tenant) return; // never another customer's events
      if (QUEST_SOURCES.test(e.type) && (!wanted.size || wanted.has("quest.changed"))) questChanged();
      const topic = TOPICS[e.type];
      if (!topic || (wanted.size && !wanted.has(topic))) return;
      const ids: number[] = Array.isArray(e.payload.persona_ids) ? e.payload.persona_ids.map(Number) : [];
      if (!ids.some((id) => mine.has(id))) return; // only the personas concerned
      const { persona_ids: _hidden, ...open } = e.payload;
      res.write(`event: ${topic}\ndata: ${JSON.stringify({ topic, at: new Date().toISOString(), ...open })}\n\n`);
    });
    const end = () => { clearInterval(refresh); clearInterval(ping); if (questTimer) clearTimeout(questTimer); off(); };
    req.on("close", end);
    res.on("error", end);
  };
}
