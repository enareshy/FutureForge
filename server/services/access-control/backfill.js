// Give records that have no owning organization one, so department rules can see them.
//
// Records created before the access model existed (or by integrations) may carry no organization; a department user
// can never see such a record. The safe default owner is the customer's root organization (the tenant itself), which
// only people with a grant held across the whole customer can reach, so nothing becomes more visible than before.
import { queryAllAsync, runAsync } from "../../db-async.js";
import { listObjectTypes, objectTypeInfo } from "./registry.js";

/** Report (and with `apply: true` fix) records without an owner. Returns one line per record type that had any. */
export async function backfillOwners(db, { apply = false } = {}) {
  const report = [];
  const seen = new Set();
  for (const { type } of listObjectTypes()) {
    const info = objectTypeInfo(type);
    if (seen.has(info.table)) continue;
    seen.add(info.table);
    const column = info.orgColumn;
    // Some record types (workflow approvals) inherit their owner from a parent and have no organization column of their own.
    const has = await queryAllAsync(db, "SELECT 1 AS x FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?", [info.table, column]);
    if (!has.length) continue;
    const rows = await queryAllAsync(db, `SELECT ${info.tenantColumn} AS tenant_id, COUNT(*) AS c FROM ${info.table} WHERE ${column} IS NULL AND ${info.tenantColumn} IS NOT NULL GROUP BY ${info.tenantColumn}`);
    for (const row of rows) {
      let fixed = 0;
      if (apply) fixed = (await runAsync(db, `UPDATE ${info.table} SET ${column} = ${info.tenantColumn} WHERE ${column} IS NULL AND ${info.tenantColumn} = ?`, [row.tenant_id])).changes;
      report.push({ type, table: info.table, tenant_id: Number(row.tenant_id), without_owner: Number(row.c), fixed });
    }
  }
  return report;
}
