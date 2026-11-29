// Operator CLI for the enterprise -> AI platform sync (docs/AI_SYNC_DESIGN.md).
//
//   node scripts/ai-sync.js subscribe --tenant 1            create the event subscriptions for a tenant (idempotent)
//   node scripts/ai-sync.js backfill  --tenant 1 [--dry-run] [--page-size 200]
//                                                           send the tenant's current PDM items/revisions and BOMs to the AI platform
//
// Environment: the usual PG* / DATABASE_URL settings, plus for `backfill`
//   AI_SYNC_ENABLED=true  AI_SYNC_URL=https://<ai-host>/api/v1/ai/sync/events  AI_SYNC_SECRET=<shared secret>
import { openDatabase, migrate } from "../server/db.js";
import { readAiSyncConfig } from "../server/services/ai-sync/config.js";
import { backfillTenant } from "../server/services/ai-sync/backfill.js";
import { ensureAiSyncSubscriptions } from "../server/services/ai-sync/index.js";

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command, tenants: [], dryRun: false, pageSize: 200 };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--tenant") options.tenants.push(Number(rest[(i += 1)]));
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--page-size") options.pageSize = Number(rest[(i += 1)]);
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
if (!["subscribe", "backfill"].includes(options.command)) fail("usage: ai-sync.js <subscribe|backfill> --tenant <id> [--dry-run] [--page-size N]");
if (!options.tenants.length || options.tenants.some((id) => !Number.isInteger(id) || id <= 0)) fail("--tenant <positive integer> is required");
if (!Number.isInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 5000) fail("--page-size must be between 1 and 5000");

const db = openDatabase();
migrate(db); // no-op when the schema is current; guarantees the tables the commands read exist

if (options.command === "subscribe") {
  for (const tenantId of options.tenants) {
    const result = ensureAiSyncSubscriptions(db, { tenantId });
    console.log(`tenant ${tenantId}: created ${result.created.length}, already present ${result.existing.length}, skipped ${result.skipped.length}`);
    for (const skipped of result.skipped) console.log(`  skipped ${skipped.event_type}: ${skipped.reason}`);
  }
} else {
  const config = readAiSyncConfig();
  if (!options.dryRun && !config.enabled) fail("AI_SYNC_ENABLED is not true; refusing to send (use --dry-run to count only)");
  let exitCode = 0;
  for (const tenantId of options.tenants) {
    const summary = await backfillTenant(db, tenantId, {
      config,
      pageSize: options.pageSize,
      dryRun: options.dryRun,
      onProgress: (s) => process.stdout.write(`\r tenant ${tenantId}: ${s.items} items, ${s.revisions} revisions, ${s.boms} boms, ${s.bom_revisions} bom revisions, ${s.bom_lines} bom lines, ${s.bom_substitutes} substitutes, ${s.failed} failed`),
    });
    process.stdout.write("\n");
    console.log(
      `tenant ${tenantId}${options.dryRun ? " (dry run)" : ""}: ${summary.items} items, ${summary.revisions} revisions, ` +
        `${summary.boms} boms, ${summary.bom_revisions} bom revisions, ${summary.bom_lines} bom lines, ${summary.bom_substitutes} substitutes; ` +
        `sent ${summary.sent} (${summary.duplicates} already known), failed ${summary.failed}${summary.aborted ? " — ABORTED after repeated failures" : ""}`
    );
    for (const error of summary.errors) console.log(`  ${error}`);
    if (summary.failed || summary.aborted) exitCode = 1;
  }
  process.exitCode = exitCode;
}
await db.close?.();
