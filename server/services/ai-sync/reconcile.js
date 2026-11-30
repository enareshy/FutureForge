// Keeps every tenant synced without anyone running commands.
//
// Enabling sync used to mean "subscribe and backfill each tenant by hand", which silently leaves out any tenant created
// afterwards. The job worker now runs this on a timer. For each tenant, every cycle:
//
//   1. makes sure the AI subscriptions exist (idempotent; a new tenant, or event types registered later, get theirs),
//   2. backfills when subscriptions were just created (events before that moment were never forwarded), when an earlier
//      backfill failed, or the first time this process sees the tenant and the drift check finds records the AI
//      platform never received. Backfill is idempotent (deterministic event refs), so repeating it is safe.
//
// Nothing here runs unless AI_SYNC_ENABLED is true. A tenant that fails is retried next cycle and never blocks the rest.

import { queryAll } from "../../db.js";
import { readAiSyncConfig } from "./config.js";
import { backfillTenant } from "./backfill.js";
import { compareDrift, enterpriseCounts, fetchAiDrift } from "./drift.js";
import { ensureAiSyncSubscriptions } from "./index.js";

export function listTenantIds(db) {
  return queryAll(db, "SELECT DISTINCT tenant_id FROM organizations WHERE tenant_id IS NOT NULL ORDER BY tenant_id")
    .map((row) => Number(row.tenant_id))
    .filter((id) => Number.isInteger(id) && id > 0);
}

/**
 * One reconcile pass. `state` carries what this process already knows ({ checked: Set, retry: Set }) and is
 * returned so the caller can keep it between passes.
 */
export async function reconcileAiSyncTenants(db, state = { checked: new Set(), retry: new Set() }, deps = {}) {
  const {
    config = readAiSyncConfig(),
    tenants = listTenantIds,
    ensure = ensureAiSyncSubscriptions,
    backfill = backfillTenant,
    counts = enterpriseCounts,
    fetchDrift = fetchAiDrift,
    log = () => {},
  } = deps;
  const outcome = { enabled: Boolean(config.enabled), tenants: 0, subscribed: [], backfilled: [], repaired: [], failed: [] };
  if (!config.enabled) return { ...outcome, state };

  for (const tenantId of tenants(db)) {
    outcome.tenants += 1;
    try {
      const subscriptions = ensure(db, { tenantId });
      let reason = null;
      if (subscriptions.created.length > 0) {
        outcome.subscribed.push(tenantId);
        reason = "new subscriptions";
      } else if (state.retry.has(tenantId)) {
        reason = "retry after a failed backfill";
      } else if (!state.checked.has(tenantId)) {
        // First sight of this tenant in this process: repair anything the AI platform never received.
        const report = compareDrift(counts(db, tenantId), await fetchDrift(config, tenantId));
        state.checked.add(tenantId);
        if (report.unexplained > 0) {
          reason = `${report.unexplained} record(s) missing`;
          outcome.repaired.push(tenantId);
        }
      }
      if (reason) {
        const summary = await backfill(db, tenantId, { config });
        if (summary.failed || summary.aborted) {
          state.retry.add(tenantId);
          outcome.failed.push({ tenantId, reason: `backfill (${reason}) incomplete: ${summary.errors?.[0] || "see logs"}` });
        } else {
          state.retry.delete(tenantId);
          state.checked.add(tenantId);
          outcome.backfilled.push(tenantId);
          log("info", "ai_sync.tenant_backfilled", { tenant_id: tenantId, reason, sent: summary.sent, duplicates: summary.duplicates });
        }
      }
    } catch (error) {
      outcome.failed.push({ tenantId, reason: error.message });
      log("warn", "ai_sync.tenant_reconcile_failed", { tenant_id: tenantId, error: error.message });
    }
  }
  return { ...outcome, state };
}
