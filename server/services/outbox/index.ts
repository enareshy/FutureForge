// Transactional outbox for records (data model phase 1, step 6). See docs/RECORDS_AND_OUTBOX.md.
//
// appendEvent is called by the save path INSIDE the transaction that changes the record, so an event exists if and only
// if the change committed. Later projections (graph, search, AI embeddings) read events and must be idempotent.
//
// Event contract (version 1): event_id, tenant_id, event_type, type_key, record_id, row_version, committed_at, seq,
// and a payload with the record's number, name, revision, state and state category at that version.
// The order of one record's events is its row_version; seq is the order the events were written.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { uuidv7 } from "../ids/uuidv7.ts";

type Db = any;

export const EVENT_CONTRACT_VERSION = 1;
export const EVENT_TYPES = ["record.created", "record.changed", "record.deleted"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface RecordEvent {
  seq: number;
  event_id: string;
  tenant_id: number;
  event_type: EventType;
  type_key: string;
  record_id: string;
  row_version: number;
  committed_at: string;
  payload: Record<string, any>;
}

const parse = (v: unknown): any => (typeof v === "string" ? JSON.parse(v) : v);

/** Write one event. Must run inside the transaction that changed the record. */
export async function appendEvent(
  db: Db,
  event: { tenant_id: number; event_type: EventType; type_key: string; record_id: string; row_version: number; payload: Record<string, any> }
): Promise<string> {
  const id = uuidv7();
  await queryOneAsync(
    db,
    `INSERT INTO record_outbox (tenant_id, event_id, event_type, type_key, record_id, row_version, committed_at, payload)
     VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp(), $7::jsonb) RETURNING seq`,
    [event.tenant_id, id, event.event_type, event.type_key, event.record_id, event.row_version, JSON.stringify(event.payload)]
  );
  return id;
}

/** Events of one customer after a position, in the order they were written. */
export async function readEvents(db: Db, tenantId: number, opts: { afterSeq?: number; limit?: number; recordId?: string } = {}): Promise<RecordEvent[]> {
  const rows = await queryAllAsync(
    db,
    `SELECT seq, event_id, tenant_id, event_type, type_key, record_id, row_version, committed_at, payload
       FROM record_outbox
      WHERE tenant_id = $1 AND seq > $2 AND ($4::uuid IS NULL OR record_id = $4::uuid)
      ORDER BY seq LIMIT $3`,
    [tenantId, opts.afterSeq ?? 0, opts.limit ?? 1000, opts.recordId ?? null]
  );
  return rows.map((r: any) => ({ ...r, seq: Number(r.seq), tenant_id: Number(r.tenant_id), row_version: Number(r.row_version), payload: parse(r.payload) }));
}

/** Every field the contract promises is present and well formed. */
export function assertEventContract(e: RecordEvent): void {
  const missing = ["event_id", "tenant_id", "event_type", "type_key", "record_id", "row_version", "committed_at"].filter((k) => (e as any)[k] === undefined || (e as any)[k] === null || (e as any)[k] === "");
  if (missing.length) throw new Error(`outbox event ${e.seq} lacks ${missing.join(", ")}`);
  if (!(EVENT_TYPES as readonly string[]).includes(e.event_type)) throw new Error(`outbox event ${e.seq} has unknown type ${e.event_type}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Reference projection. A projection keeps, per record, the newest version it has seen. Applying an event is idempotent:
// an event it has already seen (same or older row_version for that record) changes nothing, so redelivery is harmless.
// ---------------------------------------------------------------------------------------------------------------

export interface ProjectedRecord {
  record_id: string;
  type_key: string;
  row_version: number;
  deleted: boolean;
  payload: Record<string, any>;
}

export type Projection = Map<string, ProjectedRecord>;

export function newProjection(): Projection {
  return new Map();
}

/** Returns true when the event changed the projection, false when it was a repeat or older than what is held. */
export function applyEvent(projection: Projection, e: RecordEvent): boolean {
  assertEventContract(e);
  const held = projection.get(e.record_id);
  if (held && held.row_version >= e.row_version) return false;
  projection.set(e.record_id, {
    record_id: e.record_id,
    type_key: e.type_key,
    row_version: e.row_version,
    deleted: e.event_type === "record.deleted",
    payload: e.payload,
  });
  return true;
}
