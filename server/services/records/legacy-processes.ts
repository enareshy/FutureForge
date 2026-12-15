// Mirror of the MES process plans onto the shared record header (data model phase 1, step 7b). See docs/PRODUCT_CORE.md.
//
// A process plan is a `process` record; its revisions (same code, revision 1, 2, ...) share a master. mes-core calls
// mirrorProcessAsync from publishMesEvent, the one place every plan create, update, delete, release, revise and obsolete
// passes. The old tables stay the writable source. Only TypeScript syntax Node can strip.
import { queryAllAsync } from "../../db-async.js";
import { reconcile, mirrorEnabled } from "./legacy-mirror.ts";
import type { Wanted } from "./legacy-mirror.ts";

const STATE_OF: Record<string, string> = { DRAFT: "in_work", RELEASED: "released", SUPERSEDED: "superseded", OBSOLETE: "obsolete" };
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** Bring the records of every revision of one plan code in line with mes_process_plans. Idempotent. */
export async function mirrorProcessAsync(db: any, tenantId: number, code: string, alsoPlanIds: number[] = []): Promise<void> {
  if (!mirrorEnabled() || !code) return;
  const plans = await queryAllAsync(
    db,
    "SELECT id, code, revision, name, description, status, created_at, created_by FROM mes_process_plans WHERE tenant_id = $1 AND code = $2 ORDER BY revision, id",
    [tenantId, code]
  );
  const wanted: Wanted[] = plans.map((p: any) => ({
    legacy_kind: "mes_process_plan",
    legacy_id: Number(p.id),
    type_key: "process",
    number: p.code,
    name: text(p.name) || p.code,
    revision: String(p.revision),
    revision_seq: Number(p.revision),
    state: STATE_OF[p.status] ?? "in_work",
    ext: { description: text(p.description) },
    created_at: p.created_at,
    created_by: text(p.created_by),
    updated_by: text(p.created_by),
  }));
  await reconcile(db, tenantId, { mes_process_plan: [...plans.map((p: any) => Number(p.id)), ...alsoPlanIds] }, wanted, `process plan ${code}`);
}

export async function backfillProcessesAsync(db: any, tenantId?: number): Promise<number> {
  const rows = await queryAllAsync(db, "SELECT DISTINCT tenant_id, code FROM mes_process_plans WHERE ($1::bigint IS NULL OR tenant_id = $1) ORDER BY tenant_id, code", [tenantId ?? null]);
  for (const r of rows) await mirrorProcessAsync(db, Number(r.tenant_id), r.code);
  return rows.length;
}
