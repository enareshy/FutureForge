// Save path of the pilot types (data model phase 1, step 6). See docs/RECORDS_AND_OUTBOX.md.
//
// Pilot types: `part`, `document` and every registry type built on them. Each create, change and delete writes the
// record and ONE outbox event in the same transaction; a rollback removes both.
// Core logic decides by status CATEGORY from the registry, never by a customer's status name.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { uuidv7 } from "../ids/uuidv7.ts";
import { appendEvent } from "../outbox/index.ts";
import { effectiveType, getDefinition, stateCategory } from "../registry/index.ts";
import { runBefore } from "./hooks.ts";
import { assertTypeWritable } from "./modules.ts";

type Db = any;

export const PILOT_ROOTS = ["item", "part", "document", "process"];

export class RecordError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RecordError";
    this.code = code;
  }
}

export interface RecordRow {
  tenant_id: number;
  id: string;
  type_key: string;
  number: string;
  name: string;
  master_id: string;
  revision: string;
  revision_seq: number;
  lifecycle_key: string;
  state: string;
  state_category: string;
  ext: Record<string, any>;
  row_version: number;
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
}

const parse = (v: unknown): any => (typeof v === "string" ? JSON.parse(v) : v);
const COLUMNS = "tenant_id, id, type_key, number, name, master_id, revision, revision_seq, lifecycle_key, state, state_category, ext, row_version, created_at, created_by, updated_at, updated_by";

function toRecord(r: any): RecordRow {
  return { ...r, tenant_id: Number(r.tenant_id), row_version: Number(r.row_version), revision_seq: Number(r.revision_seq), ext: parse(r.ext) };
}

function eventPayload(r: RecordRow, change?: "save" | "status") {
  return { ...(change ? { change } : {}), number: r.number, name: r.name, revision: r.revision, state: r.state, state_category: r.state_category, lifecycle_key: r.lifecycle_key };
}

async function pilotType(db: Db, tenantId: number, typeKey: string) {
  let type;
  try {
    type = await effectiveType(db, tenantId, typeKey);
  } catch (err: any) {
    throw new RecordError("UNKNOWN_TYPE", err.message);
  }
  if (![typeKey, ...type.ancestors].some((k) => PILOT_ROOTS.includes(k))) throw new RecordError("NOT_A_PILOT_TYPE", `type ${typeKey} is not a pilot type`);
  if (!type.lifecycle) throw new RecordError("NO_LIFECYCLE", `type ${typeKey} has no lifecycle`);
  return type;
}

/** Display number from the type's numbering definition; the counter is per customer and rolls back with the save. */
async function nextNumber(db: Db, tenantId: number, numberingKey: string | null): Promise<string> {
  const def = numberingKey ? await getDefinition(db, tenantId, "numbering", numberingKey) : undefined;
  if (!def) throw new RecordError("NO_NUMBERING", "the type has no numbering; give the record a number");
  const row = await queryOneAsync(
    db,
    `INSERT INTO record_counters (tenant_id, numbering_key, last_value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, numbering_key) DO UPDATE SET last_value = record_counters.last_value + 1 RETURNING last_value`,
    [tenantId, numberingKey]
  );
  return String(def.body.pattern).replace(/\{seq:(\d+)\}/, (_m: string, n: string) => String(row.last_value).padStart(Number(n), "0"));
}

function checkExt(type: Awaited<ReturnType<typeof pilotType>>, ext: Record<string, any>, creating: boolean) {
  const known = new Set(type.attributes.map((a) => a.key));
  for (const k of Object.keys(ext)) if (!known.has(k)) throw new RecordError("UNKNOWN_ATTRIBUTE", `${k} is not an attribute of ${type.key}`);
  if (creating) {
    for (const a of type.attributes) {
      if (a.required && (ext[a.key] === undefined || ext[a.key] === null || ext[a.key] === "")) throw new RecordError("REQUIRED_ATTRIBUTE", `${a.key} is required`);
    }
  }
}

export async function createRecord(
  db: Db,
  tenantId: number,
  input: { type_key: string; name: string; number?: string; ext?: Record<string, any>; by?: string }
): Promise<RecordRow> {
  if (!input.name || !String(input.name).trim()) throw new RecordError("NAME_REQUIRED", "name is required");
  return transactionAsync(db, async () => {
    await assertTypeWritable(db, tenantId, input.type_key);
    const type = await pilotType(db, tenantId, input.type_key);
    const ext = input.ext ?? {};
    checkExt(type, ext, true);
    const lifecycle = (await getDefinition(db, tenantId, "lifecycle", type.lifecycle as string))!;
    const initial = lifecycle.body.initial as string;
    const category = await stateCategory(db, tenantId, type.lifecycle as string, initial);
    const number = input.number ?? (await nextNumber(db, tenantId, type.numbering));
    await runBefore(db, "before_create", {
      tenant_id: tenantId, type_key: input.type_key, record_id: null, before: null,
      after: { type_key: input.type_key, number, name: input.name, state: initial, state_category: category, lifecycle_key: type.lifecycle, ext },
    });
    const id = uuidv7();
    let row;
    try {
      row = await queryOneAsync(
        db,
        `INSERT INTO records (tenant_id, id, type_key, number, name, master_id, lifecycle_key, state, state_category, ext, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $2, $6, $7, $8, $9::jsonb, $10, $10) RETURNING ${COLUMNS}`,
        [tenantId, id, input.type_key, number, input.name, type.lifecycle, initial, category, JSON.stringify(ext), input.by ?? ""]
      );
    } catch (err: any) {
      if (/records_number_revision_uq|tenant_id_number_revision_key/.test(String(err?.message))) throw new RecordError("NUMBER_TAKEN", `number ${number} is already used by this customer`);
      throw err;
    }
    const rec = toRecord(row);
    await appendEvent(db, { tenant_id: tenantId, event_type: "record.created", type_key: rec.type_key, record_id: rec.id, row_version: rec.row_version, payload: eventPayload(rec) });
    return rec;
  });
}

async function lockRecord(db: Db, tenantId: number, id: string): Promise<RecordRow> {
  const row = await queryOneAsync(db, `SELECT ${COLUMNS} FROM records WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
  if (!row) throw new RecordError("NOT_FOUND", "record not found");
  return toRecord(row);
}

function checkVersion(current: RecordRow, expected: number | undefined) {
  if (expected !== undefined && expected !== current.row_version) throw new RecordError("VERSION_CONFLICT", `record is at version ${current.row_version}, not ${expected}`);
}

/** Change name and/or ext. `expected_version` is the optimistic check: the caller saw this version. */
export async function updateRecord(
  db: Db,
  tenantId: number,
  id: string,
  input: { name?: string; ext?: Record<string, any>; expected_version?: number; by?: string }
): Promise<RecordRow> {
  return transactionAsync(db, async () => {
    const cur = await lockRecord(db, tenantId, id);
    checkVersion(cur, input.expected_version);
    await assertTypeWritable(db, tenantId, cur.type_key, `record ${cur.number}`);
    const type = await pilotType(db, tenantId, cur.type_key);
    const ext = { ...cur.ext, ...(input.ext ?? {}) };
    checkExt(type, input.ext ?? {}, false);
    await runBefore(db, "before_save", {
      tenant_id: tenantId, type_key: cur.type_key, record_id: id, before: cur, after: { ...cur, name: input.name ?? cur.name, ext },
    });
    const row = await queryOneAsync(
      db,
      `UPDATE records SET name = $3, ext = $4::jsonb, row_version = row_version + 1, updated_at = now(), updated_by = $5
        WHERE tenant_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [tenantId, id, input.name ?? cur.name, JSON.stringify(ext), input.by ?? ""]
    );
    const rec = toRecord(row);
    await appendEvent(db, { tenant_id: tenantId, event_type: "record.changed", type_key: rec.type_key, record_id: rec.id, row_version: rec.row_version, payload: eventPayload(rec, "save") });
    return rec;
  });
}

/** Move to another state of the record's lifecycle. The category is read from the registry. */
export async function changeState(db: Db, tenantId: number, id: string, toState: string, opts: { expected_version?: number; by?: string } = {}): Promise<RecordRow> {
  return transactionAsync(db, async () => {
    const cur = await lockRecord(db, tenantId, id);
    checkVersion(cur, opts.expected_version);
    await assertTypeWritable(db, tenantId, cur.type_key, `record ${cur.number}`);
    const lifecycle = await getDefinition(db, tenantId, "lifecycle", cur.lifecycle_key);
    if (!lifecycle) throw new RecordError("UNKNOWN_LIFECYCLE", `lifecycle ${cur.lifecycle_key} is not defined`);
    if (!(lifecycle.body.transitions ?? []).some((t: any) => t.from === cur.state && t.to === toState)) {
      throw new RecordError("TRANSITION_NOT_ALLOWED", `the lifecycle does not allow ${cur.state} -> ${toState}`);
    }
    const category = await stateCategory(db, tenantId, cur.lifecycle_key, toState);
    await runBefore(db, "before_status_change", {
      tenant_id: tenantId, type_key: cur.type_key, record_id: id, before: cur, after: { ...cur, state: toState, state_category: category },
    });
    const row = await queryOneAsync(
      db,
      `UPDATE records SET state = $3, state_category = $4, row_version = row_version + 1, updated_at = now(), updated_by = $5
        WHERE tenant_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [tenantId, id, toState, category, opts.by ?? ""]
    );
    const rec = toRecord(row);
    await appendEvent(db, { tenant_id: tenantId, event_type: "record.changed", type_key: rec.type_key, record_id: rec.id, row_version: rec.row_version, payload: eventPayload(rec, "status") });
    return rec;
  });
}

/** Delete a record that nothing points to. The event carries the next row_version, so a record's events stay in order. */
export async function deleteRecord(db: Db, tenantId: number, id: string, opts: { expected_version?: number } = {}): Promise<void> {
  await transactionAsync(db, async () => {
    const cur = await lockRecord(db, tenantId, id);
    checkVersion(cur, opts.expected_version);
    await assertTypeWritable(db, tenantId, cur.type_key, `record ${cur.number}`);
    const used = await queryOneAsync(
      db,
      `SELECT (SELECT count(*) FROM record_relations WHERE tenant_id = $1 AND (source_id = $2 OR target_id = $2))
            + (SELECT count(*) FROM record_bom_lines WHERE tenant_id = $1 AND (parent_id = $2 OR child_id = $2)) AS n`,
      [tenantId, id]
    );
    if (Number(used.n) > 0) throw new RecordError("IN_USE", "the record has relations or BOM lines; remove them first");
    await runAsync(db, "DELETE FROM records WHERE tenant_id = $1 AND id = $2", [tenantId, id]);
    await appendEvent(db, { tenant_id: tenantId, event_type: "record.deleted", type_key: cur.type_key, record_id: id, row_version: cur.row_version + 1, payload: eventPayload(cur) });
  });
}

/** Only this customer's record: another customer's id or number is simply not found. */
export async function getRecord(db: Db, tenantId: number, id: string): Promise<RecordRow | null> {
  const row = await queryOneAsync(db, `SELECT ${COLUMNS} FROM records WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
  return row ? toRecord(row) : null;
}

/** The newest revision with this display number. */
export async function findByNumber(db: Db, tenantId: number, number: string): Promise<RecordRow | null> {
  const row = await queryOneAsync(db, `SELECT ${COLUMNS} FROM records WHERE tenant_id = $1 AND number = $2 ORDER BY revision_seq DESC LIMIT 1`, [tenantId, number]);
  return row ? toRecord(row) : null;
}

/** All revisions of a record's master, oldest first. */
export async function listRevisions(db: Db, tenantId: number, masterId: string): Promise<RecordRow[]> {
  const rows = await queryAllAsync(db, `SELECT ${COLUMNS} FROM records WHERE tenant_id = $1 AND master_id = $2 ORDER BY revision_seq`, [tenantId, masterId]);
  return rows.map(toRecord);
}

/** A, B, ... Z, AA, AB ...; a numeric label counts up. */
export function nextRevisionLabel(label: string): string {
  if (/^\d+$/.test(label)) return String(Number(label) + 1);
  const chars = label.toUpperCase().split("");
  for (let i = chars.length - 1; i >= 0; i--) {
    if (chars[i] !== "Z") {
      chars[i] = String.fromCharCode(chars[i].charCodeAt(0) + 1);
      return chars.join("");
    }
    chars[i] = "A";
  }
  return "A" + chars.join("");
}

/** Start the next revision: a new record that shares the master, in the initial state of the lifecycle. */
export async function createRevision(db: Db, tenantId: number, id: string, opts: { by?: string } = {}): Promise<RecordRow> {
  return transactionAsync(db, async () => {
    const src = await lockRecord(db, tenantId, id);
    await pilotType(db, tenantId, src.type_key);
    const last = await queryOneAsync(db, "SELECT revision, revision_seq FROM records WHERE tenant_id = $1 AND master_id = $2 ORDER BY revision_seq DESC LIMIT 1", [tenantId, src.master_id]);
    const lifecycle = (await getDefinition(db, tenantId, "lifecycle", src.lifecycle_key))!;
    const initial = lifecycle.body.initial as string;
    const category = await stateCategory(db, tenantId, src.lifecycle_key, initial);
    const row = await queryOneAsync(
      db,
      `INSERT INTO records (tenant_id, id, type_key, number, name, master_id, revision, revision_seq, lifecycle_key, state, state_category, ext, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $13) RETURNING ${COLUMNS}`,
      [tenantId, uuidv7(), src.type_key, src.number, src.name, src.master_id, nextRevisionLabel(last.revision), Number(last.revision_seq) + 1, src.lifecycle_key, initial, category, JSON.stringify(src.ext), opts.by ?? ""]
    );
    const rec = toRecord(row);
    await appendEvent(db, { tenant_id: tenantId, event_type: "record.created", type_key: rec.type_key, record_id: rec.id, row_version: 1, payload: eventPayload(rec) });
    return rec;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Relations and BOM lines (links by global id; the tenant is part of every key, so links never cross customers)
// ---------------------------------------------------------------------------------------------------------------

export async function relate(db: Db, tenantId: number, input: { type_key: string; source_id: string; target_id: string; ext?: Record<string, any>; by?: string }): Promise<string> {
  const def = await getDefinition(db, tenantId, "relationship_type", input.type_key);
  if (!def) throw new RecordError("UNKNOWN_RELATIONSHIP_TYPE", `relationship type ${input.type_key} is not defined`);
  const id = uuidv7();
  await runAsync(
    db,
    "INSERT INTO record_relations (tenant_id, id, type_key, source_id, target_id, ext, created_by) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)",
    [tenantId, id, input.type_key, input.source_id, input.target_id, JSON.stringify(input.ext ?? {}), input.by ?? ""]
  );
  return id;
}

export async function unrelate(db: Db, tenantId: number, relationId: string): Promise<void> {
  await runAsync(db, "DELETE FROM record_relations WHERE tenant_id = $1 AND id = $2", [tenantId, relationId]);
}

/** Records this one points to (`out`) or that point to it (`in`), by relationship type. */
export async function related(db: Db, tenantId: number, id: string, direction: "out" | "in", typeKey?: string): Promise<Array<{ relation_id: string; type_key: string; record_id: string }>> {
  const [near, far] = direction === "out" ? ["source_id", "target_id"] : ["target_id", "source_id"];
  const rows = await queryAllAsync(
    db,
    `SELECT id AS relation_id, type_key, ${far} AS record_id FROM record_relations WHERE tenant_id = $1 AND ${near} = $2 AND ($3::text IS NULL OR type_key = $3) ORDER BY id`,
    [tenantId, id, typeKey ?? null]
  );
  return rows;
}

export async function addBomLine(
  db: Db,
  tenantId: number,
  input: { parent_id: string; child_id: string; quantity: number; uom?: string; find_number?: string; position?: number; bom_id?: string; by?: string }
): Promise<string> {
  const id = uuidv7();
  // the keys a BOM line is known by are the records' display numbers (what where-used recurses over)
  const keys = await queryAllAsync(db, "SELECT id, number FROM records WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [tenantId, [input.parent_id, input.child_id]]);
  const keyOf = (rid: string) => keys.find((k: any) => k.id === rid)?.number ?? null;
  if (!keyOf(input.child_id)) throw new RecordError("NOT_FOUND", "the child record was not found");
  await runAsync(
    db,
    `INSERT INTO record_bom_lines (tenant_id, id, bom_id, parent_id, child_id, parent_key, child_key, quantity, uom, find_number, position, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [tenantId, id, input.bom_id ?? null, input.parent_id, input.child_id, keyOf(input.parent_id), keyOf(input.child_id), input.quantity, input.uom ?? "each", input.find_number ?? "", input.position ?? 0, input.by ?? ""]
  );
  return id;
}

export async function bomLines(db: Db, tenantId: number, parentId: string) {
  return queryAllAsync(db, "SELECT id, child_id, quantity, uom, find_number, position FROM record_bom_lines WHERE tenant_id = $1 AND parent_id = $2 ORDER BY position, id", [tenantId, parentId]);
}
