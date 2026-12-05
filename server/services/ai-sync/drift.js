// Drift check: compares what the enterprise holds with what the AI platform has projected from it.
//
// The AI platform answers a signed `POST /sync/drift` (same HMAC as events, no user session) with its
// counts for the tenant plus the reasons rows were skipped or failed. A gap is normal when records are
// not projectable (for example BOM lines whose parts are not PDM items); the report lists the reasons so
// the gap can be explained, and flags what is *not* normal: failed rows, a backlog, or the AI holding
// more than the enterprise does.
import { queryOne } from "../../db.js";
import { SIGNATURE_HEADER, signBody } from "./signing.js";

export const DRIFT_KINDS = Object.freeze([
  "items", "bom_headers", "bom_lines", "bom_substitutes",
  "change_requests", "change_orders", "change_affected", "quality_issues", "quality_actions", "quality_inspections",
  "mes_nodes", "mes_resources", "mes_plans", "mes_work_orders", "mes_lots", "mes_serials", "mes_executions", "mes_service_requests",
  "mes_dispatch_lists", "mes_vendors", "mes_sourcing_events", "mes_purchase_agreements", "proc_requisitions", "proc_orders", "proc_invoices",
]);

// What the enterprise holds, counted with the same notion of "present" as the AI side (DOCUMENT items are
// not product structure, so they are not expected in the AI model).
const COUNT_SQL = {
  items: "SELECT COUNT(*) AS c FROM pdm_items WHERE tenant_id = ? AND item_type <> 'DOCUMENT'",
  bom_headers: "SELECT COUNT(*) AS c FROM bom_headers WHERE tenant_id = ?",
  bom_lines: "SELECT COUNT(*) AS c FROM bom_lines WHERE tenant_id = ?",
  bom_substitutes: "SELECT COUNT(*) AS c FROM bom_substitutes WHERE tenant_id = ?",
  change_requests: "SELECT COUNT(*) AS c FROM change_requests WHERE tenant_id = ?",
  change_orders: "SELECT COUNT(*) AS c FROM change_orders WHERE tenant_id = ?",
  change_affected: "SELECT COUNT(*) AS c FROM change_affected_items WHERE tenant_id = ?",
  quality_issues: "SELECT COUNT(*) AS c FROM quality_issues WHERE tenant_id = ?",
  quality_actions: "SELECT COUNT(*) AS c FROM quality_corrective_actions WHERE tenant_id = ?",
  quality_inspections: "SELECT COUNT(*) AS c FROM quality_inspections WHERE tenant_id = ?",
  // MES: the AI keeps a deleted record archived (history) and counts only the live ones, so what maps to "archived" there is left out here.
  mes_nodes: "SELECT COUNT(*) AS c FROM mes_factory_nodes WHERE tenant_id = ?",
  mes_resources: "SELECT COUNT(*) AS c FROM mes_resources WHERE tenant_id = ? AND status <> 'RETIRED'",
  mes_plans: "SELECT COUNT(*) AS c FROM mes_process_plans WHERE tenant_id = ?",
  mes_work_orders: "SELECT COUNT(*) AS c FROM mes_work_orders WHERE tenant_id = ?",
  mes_lots: "SELECT COUNT(*) AS c FROM mes_lots WHERE tenant_id = ? AND status <> 'SCRAPPED'",
  mes_serials: "SELECT COUNT(*) AS c FROM mes_serials WHERE tenant_id = ? AND status <> 'SCRAPPED'",
  mes_executions: "SELECT COUNT(*) AS c FROM mes_operation_executions WHERE tenant_id = ?",
  mes_service_requests: "SELECT COUNT(*) AS c FROM mes_service_requests WHERE tenant_id = ? AND status <> 'CANCELLED'",
  mes_dispatch_lists: "SELECT COUNT(*) AS c FROM mes_dispatch_lists WHERE tenant_id = ? AND status <> 'CANCELLED'",
  mes_vendors: "SELECT COUNT(*) AS c FROM mes_vendors WHERE tenant_id = ? AND status <> 'DISQUALIFIED'",
  mes_sourcing_events: "SELECT COUNT(*) AS c FROM mes_sourcing_events WHERE tenant_id = ? AND status <> 'CANCELLED'",
  mes_purchase_agreements: "SELECT COUNT(*) AS c FROM mes_purchase_agreements WHERE tenant_id = ? AND status <> 'CANCELLED'",
  proc_requisitions: "SELECT COUNT(*) AS c FROM proc_requisitions r WHERE r.tenant_id = ? AND r.is_template = false AND COALESCE((SELECT s.kind FROM change_workflow_statuses s WHERE s.workflow_id = r.workflow_id AND s.code = r.status), '') <> 'closed-negative'",
  proc_orders: "SELECT COUNT(*) AS c FROM proc_orders o WHERE o.tenant_id = ? AND COALESCE((SELECT s.kind FROM change_workflow_statuses s WHERE s.workflow_id = o.workflow_id AND s.code = o.status), '') <> 'closed-negative'",
  proc_invoices: "SELECT COUNT(*) AS c FROM proc_invoices WHERE tenant_id = ? AND status <> 'CANCELLED'",
};

export function enterpriseCounts(db, tenantId, { query = queryOne } = {}) {
  const counts = {};
  for (const kind of DRIFT_KINDS) counts[kind] = Number(query(db, COUNT_SQL[kind], [Number(tenantId)])?.c || 0);
  return counts;
}

export function driftUrl(config) {
  if (config.driftUrl) return config.driftUrl;
  if (!config.url) return "";
  return config.url.replace(/\/sync\/events\/?$/, "/sync/drift");
}

export async function fetchAiDrift(config, tenantId, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const url = driftUrl(config);
  if (!url || !config.secret) throw new Error("AI_SYNC_URL (or AI_SYNC_DRIFT_URL) and AI_SYNC_SECRET are required");
  const body = JSON.stringify({ tenant_id: Number(tenantId) });
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: signBody(config.secret, body, Math.floor(now() / 1000)) },
      body,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch {
    throw new Error("AI drift request failed to connect"); // no URL or secret in the message
  }
  if (!response.ok) throw new Error(`AI drift request was rejected (HTTP ${response.status})`);
  return response.json();
}

export function compareDrift(enterprise, ai) {
  const rows = DRIFT_KINDS.map((kind) => {
    const expected = Number(enterprise[kind] || 0);
    const actual = Number(ai.counts?.[kind] || 0);
    return { kind, enterprise: expected, ai: actual, gap: expected - actual };
  });
  const failed = Number(ai.inbox?.failed || 0);
  const pending = Number(ai.pending || 0);
  const extras = rows.filter((row) => row.gap < 0).map((row) => row.kind);
  const skippedReasons = ai.skipped_reasons || [];
  // Skipped rows explain missing records (a record can be skipped more than once, never less), so a gap larger
  // than everything that was skipped means records were never received: the backfill has not run (or failed).
  const totalGap = rows.reduce((sum, row) => sum + Math.max(row.gap, 0), 0);
  const skippedTotal = skippedReasons.reduce((sum, entry) => sum + Number(entry.count || 0), 0);
  const unexplained = Math.max(totalGap - skippedTotal, 0);
  return {
    rows,
    pending,
    failed,
    extras,
    unexplained,
    skipped_reasons: skippedReasons,
    failed_reasons: ai.failed_reasons || [],
    // A gap explained by skipped rows is expected; these are the conditions that need attention.
    ok: failed === 0 && pending === 0 && extras.length === 0 && unexplained === 0,
  };
}

export function formatDriftReport(tenantId, report) {
  const pad = (value, width) => String(value).padEnd(width);
  const lines = [`tenant ${tenantId}: ${report.ok ? "in sync (any gap is explained below)" : "NEEDS ATTENTION"}`];
  lines.push(`  ${pad("kind", 18)}${pad("enterprise", 12)}${pad("ai", 8)}gap`);
  for (const row of report.rows) lines.push(`  ${pad(row.kind, 18)}${pad(row.enterprise, 12)}${pad(row.ai, 8)}${row.gap}`);
  if (report.pending) lines.push(`  ${report.pending} event(s) still waiting to be projected`);
  if (report.unexplained) lines.push(`  ${report.unexplained} record(s) missing from the AI platform with no recorded reason: run the backfill`);
  if (report.extras.length) lines.push(`  AI holds MORE than the enterprise for: ${report.extras.join(", ")} (deleted upstream, or a different source?)`);
  for (const entry of report.skipped_reasons) lines.push(`  skipped x${entry.count}: ${entry.reason || "(no reason recorded)"}`);
  for (const entry of report.failed_reasons) lines.push(`  FAILED x${entry.count}: ${entry.reason || "(no reason recorded)"}`);
  return lines.join("\n");
}
