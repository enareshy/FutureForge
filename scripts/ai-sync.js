// Operator CLI for the enterprise -> AI platform sync (docs/AI_SYNC_DESIGN.md).
//
//   node scripts/ai-sync.js subscribe --tenant 1            create the event subscriptions for a tenant (idempotent)
//   node scripts/ai-sync.js drift     --tenant 1            compare enterprise counts with what the AI platform holds;
//                                                           exits 1 on failed/pending events or AI holding more than the enterprise
//   node scripts/ai-sync.js backfill  --tenant 1 [--dry-run] [--page-size 200] [--refresh <tag>]
//                                                           --refresh <tag> sends every record again once (same tag = no-op), e.g. after
//                                                           the snapshot gained a field such as the owning organization
//                                                           send the tenant's current PDM items/revisions and BOMs to the AI platform
//
// Environment: the usual PG* / DATABASE_URL settings, plus for `backfill`
//   AI_SYNC_ENABLED=true  AI_SYNC_URL=https://<ai-host>/api/v1/ai/sync/events  AI_SYNC_SECRET=<shared secret>
import "../server/secrets-init.js";
import { openDatabase, migrate } from "../server/db.js";
import { readAiSyncConfig } from "../server/services/ai-sync/config.js";
import { backfillTenant } from "../server/services/ai-sync/backfill.js";
import { compareDrift, enterpriseCounts, fetchAiDrift, formatDriftReport } from "../server/services/ai-sync/drift.js";
import { ensureAiSyncSubscriptions } from "../server/services/ai-sync/index.js";
import { listTenantIds } from "../server/services/ai-sync/reconcile.js";

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command, tenants: [], allTenants: false, dryRun: false, pageSize: 200, refresh: "" };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--tenant") options.tenants.push(Number(rest[(i += 1)]));
    else if (arg === "--all-tenants") options.allTenants = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--page-size") options.pageSize = Number(rest[(i += 1)]);
    else if (arg === "--refresh") options.refresh = String(rest[(i += 1)] || "").replace(/[^A-Za-z0-9_-]/g, "");
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function fail(message) {
  console.error(`ai-sync: ${message}`);
  process.exit(1);
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  fail(error.message);
}
if (!["subscribe", "backfill", "drift"].includes(options.command)) fail("usage: ai-sync.js <subscribe|backfill|drift> (--tenant <id> | --all-tenants) [--dry-run] [--page-size N]");
if (options.allTenants && options.tenants.length) fail("use either --all-tenants or --tenant, not both");
if (!options.allTenants && (!options.tenants.length || options.tenants.some((id) => !Number.isInteger(id) || id <= 0))) fail("--tenant <positive integer> (or --all-tenants) is required");
if (!Number.isInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 5000) fail("--page-size must be between 1 and 5000");

const db = openDatabase();
migrate(db); // no-op when the schema is current; guarantees the tables the commands read exist
if (options.allTenants) options.tenants = listTenantIds(db);

if (options.command === "subscribe") {
  for (const tenantId of options.tenants) {
    const result = ensureAiSyncSubscriptions(db, { tenantId });
    console.log(`tenant ${tenantId}: created ${result.created.length}, already present ${result.existing.length}, skipped ${result.skipped.length}`);
    for (const skipped of result.skipped) console.log(`  skipped ${skipped.event_type}: ${skipped.reason}`);
  }
} else if (options.command === "drift") {
  const config = readAiSyncConfig();
  let exitCode = 0;
  for (const tenantId of options.tenants) {
    try {
      const report = compareDrift(enterpriseCounts(db, tenantId), await fetchAiDrift(config, tenantId));
      console.log(formatDriftReport(tenantId, report));
      if (!report.ok) exitCode = 1;
    } catch (error) {
      console.error(`tenant ${tenantId}: drift check failed: ${error.message}`);
      exitCode = 1;
    }
  }
  process.exitCode = exitCode;
} else {
  const config = readAiSyncConfig();
  if (!options.dryRun && !config.enabled) fail("AI_SYNC_ENABLED is not true; refusing to send (use --dry-run to count only)");
  const describe = (s) =>
    `${s.items} items, ${s.revisions} revisions, ${s.boms} boms, ${s.bom_revisions} bom revisions, ${s.bom_lines} bom lines, ` +
    `${s.bom_substitutes} substitutes, ${s.change_requests} change requests, ${s.change_orders} change orders, ` +
    `${s.change_affected} affected items, ${s.quality_issues} quality issues, ${s.quality_actions} corrective actions, ${s.quality_inspections} inspections`;
  let exitCode = 0;
  for (const tenantId of options.tenants) {
    const summary = await backfillTenant(db, tenantId, {
      config,
      pageSize: options.pageSize,
      dryRun: options.dryRun,
      refresh: options.refresh,
      onProgress: (s) => process.stdout.write(`\r tenant ${tenantId}: ${s.sent} sent, ${s.failed} failed`),
    });
    process.stdout.write("\n");
    console.log(
      `tenant ${tenantId}${options.dryRun ? " (dry run)" : ""}: ${describe(summary)}; ` +
        `sent ${summary.sent} (${summary.duplicates} already known), failed ${summary.failed}${summary.aborted ? " — ABORTED after repeated failures" : ""}`
    );
    for (const error of summary.errors) console.log(`  ${error}`);
    if (summary.failed || summary.aborted) exitCode = 1;
  }
  process.exitCode = exitCode;
}
await db.close?.();
