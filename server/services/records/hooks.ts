// Data model phase 1, step 7d: the six extension points (registry core definitions, contract version 1).
//
//   before_create, before_save, before_status_change  run INSIDE the transaction of the write and can refuse: a hook that
//                                                      throws or returns { refuse: "reason" } rolls the whole write back.
//   after_create, after_save, after_status_change     fire FROM THE OUTBOX, after commit, once per event, in outbox order
//                                                      (dispatchAfterHooks). They cannot refuse.
//
// A hook belongs to a module or to core. A module hook runs only for customers that have the module switched on.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { readEvents, type RecordEvent } from "../outbox/index.ts";
import { isModuleLicensed, EXTENSION_POINTS } from "../registry/index.ts";

type Db = any;
export type ExtensionPoint = (typeof EXTENSION_POINTS)[number];
export const CONTRACT_VERSION = 1;

export interface HookContext {
  contract_version: number;
  point: ExtensionPoint;
  db: Db;
  tenant_id: number;
  type_key: string;
  record_id: string | null; // null in before_create: the record does not exist yet
  before: Record<string, any> | null; // the record as it was (null on create)
  after: Record<string, any> | null; // the record as it will be (before-hooks) or is (after-hooks)
  event?: RecordEvent; // after-hooks: the outbox event that triggered the hook
}
export type HookResult = void | { refuse: string };
export type HookFn = (ctx: HookContext) => HookResult | Promise<HookResult>;

interface Registered { point: ExtensionPoint; name: string; module: string | null; fn: HookFn }
const hooks: Registered[] = [];

export class HookRefusal extends Error {
  code = "REFUSED_BY_HOOK";
  hook: string;
  constructor(hook: string, reason: string) {
    super(`${hook}: ${reason}`);
    this.name = "HookRefusal";
    this.hook = hook;
  }
}

export const BEFORE_POINTS: ExtensionPoint[] = ["before_create", "before_save", "before_status_change"];

export function registerHook(point: ExtensionPoint, name: string, fn: HookFn, opts: { module?: string } = {}): () => void {
  if (!(EXTENSION_POINTS as readonly string[]).includes(point)) throw new Error(`unknown extension point ${point}`);
  const entry: Registered = { point, name, module: opts.module ?? null, fn };
  hooks.push(entry);
  return () => {
    const i = hooks.indexOf(entry);
    if (i >= 0) hooks.splice(i, 1);
  };
}
export function clearHooks(): void {
  hooks.length = 0;
}
export function registeredHooks() {
  return hooks.map((h) => ({ point: h.point, name: h.name, module: h.module }));
}

async function applicable(db: Db, tenantId: number, point: ExtensionPoint): Promise<Registered[]> {
  const out: Registered[] = [];
  for (const h of hooks) {
    if (h.point !== point) continue;
    if (h.module && !(await isModuleLicensed(db, tenantId, h.module))) continue;
    out.push(h);
  }
  return out;
}

/** Run the before-hooks of a point, in registration order. The first refusal stops the write. */
export async function runBefore(db: Db, point: ExtensionPoint, ctx: Omit<HookContext, "point" | "db" | "contract_version">): Promise<void> {
  if (!BEFORE_POINTS.includes(point)) throw new Error(`${point} is not a before-point`);
  for (const h of await applicable(db, ctx.tenant_id, point)) {
    const res = await h.fn({ ...ctx, point, db, contract_version: CONTRACT_VERSION });
    if (res && typeof res === "object" && "refuse" in res) throw new HookRefusal(h.name, String(res.refuse));
  }
}

export function pointOfEvent(e: RecordEvent): ExtensionPoint | null {
  if (e.event_type === "record.created") return "after_create";
  if (e.event_type === "record.changed") return e.payload?.change === "status" ? "after_status_change" : "after_save";
  return null; // record.deleted has no extension point in contract version 1
}

const CONSUMER = "after-hooks";

/**
 * Fire the after-hooks for a customer's new outbox events. The cursor advances per event, so an event fires once even
 * if dispatch runs again or concurrently (the cursor row is locked). A failing hook is counted and logged; it does not
 * block later events and cannot undo the write.
 */
export async function dispatchAfterHooks(db: Db, tenantId: number, opts: { limit?: number } = {}): Promise<{ events: number; fired: number; failed: number }> {
  const result = { events: 0, fired: 0, failed: 0 };
  await transactionAsync(db, async () => {
    await runAsync(db, "INSERT INTO record_hook_cursors (tenant_id, consumer) VALUES ($1, $2) ON CONFLICT DO NOTHING", [tenantId, CONSUMER]);
    const cursor = await queryOneAsync(db, "SELECT last_seq FROM record_hook_cursors WHERE tenant_id = $1 AND consumer = $2 FOR UPDATE", [tenantId, CONSUMER]);
    const events = await readEvents(db, tenantId, { afterSeq: Number(cursor.last_seq), limit: opts.limit ?? 500 });
    let last = Number(cursor.last_seq);
    for (const e of events) {
      result.events += 1;
      last = e.seq;
      const point = pointOfEvent(e);
      if (!point) continue;
      const row = await queryOneAsync(db, "SELECT * FROM records WHERE tenant_id = $1 AND id = $2", [tenantId, e.record_id]);
      for (const h of await applicable(db, tenantId, point)) {
        try {
          await h.fn({
            contract_version: CONTRACT_VERSION, point, db, tenant_id: tenantId, type_key: e.type_key, record_id: e.record_id,
            before: null, after: row ? { ...row, ext: typeof row.ext === "string" ? JSON.parse(row.ext) : row.ext } : null, event: e,
          });
          result.fired += 1;
        } catch (err: any) {
          result.failed += 1;
          console.error(`[extension-point] ${point} hook ${h.name} failed for event ${e.event_id}: ${err?.message}`);
        }
      }
    }
    await runAsync(
      db,
      "UPDATE record_hook_cursors SET last_seq = $3, fired = fired + $4, failed = failed + $5, updated_at = now() WHERE tenant_id = $1 AND consumer = $2",
      [tenantId, CONSUMER, last, result.fired, result.failed]
    );
  });
  return result;
}

export async function dispatchAll(db: Db): Promise<number> {
  const tenants = await queryAllAsync(db, "SELECT DISTINCT tenant_id FROM record_outbox");
  let n = 0;
  for (const t of tenants) n += (await dispatchAfterHooks(db, Number(t.tenant_id))).events;
  return n;
}
