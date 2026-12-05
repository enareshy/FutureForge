// Cost centres (a small table, loaded by hand or by file) with an optional budget, and approver delegations.
// The budget is a warning only: a requisition over its cost centre's budget is flagged, never blocked.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { writeAuditAsync } from "../audit.js";
import { invalidProcurement, procurementConflict, procurementNotFound } from "../mes-core/errors.js";
import * as v from "../mes-core/validation.js";
import { getSettings } from "./master.js";

const bad = (message, details) => invalidProcurement(message, details);
const flag = (value) => value === true || value === "true" || value === 1 || value === "1";

const yearStart = () => `${new Date().getUTCFullYear()}-01-01`;

/** What has been approved against a cost centre this calendar year (in the customer's default currency). */
export async function committedMinor(db, tenantId, costCentreId) {
  const row = await queryOneAsync(db, "SELECT COALESCE(SUM(total_minor), 0) AS t FROM proc_requisitions WHERE tenant_id = ? AND cost_centre_id = ? AND approved_at IS NOT NULL AND approved_at >= ? AND is_template = false", [Number(tenantId), Number(costCentreId), yearStart()]);
  return Number(row.t);
}

const publicCentre = (r, committed = null) => ({
  id: Number(r.id), code: r.code, name: r.name, budget_minor: r.budget_minor == null ? null : Number(r.budget_minor), budget_currency: r.budget_currency || "", active: r.active === true,
  ...(committed == null ? {} : { committed_minor: committed, remaining_minor: r.budget_minor == null ? null : Number(r.budget_minor) - committed }),
});

export async function listCentres(db, tenantId, { all = false } = {}) {
  const rows = await queryAllAsync(db, `SELECT * FROM proc_cost_centres WHERE tenant_id = ?${all ? "" : " AND active = true"} ORDER BY code`, [Number(tenantId)]);
  const items = [];
  for (const r of rows) items.push(publicCentre(r, r.budget_minor == null ? null : await committedMinor(db, tenantId, r.id)));
  return { items };
}

export async function saveCentre(db, tenantId, body = {}, actor = null, ip = null, id = null) {
  const tenant = Number(tenantId);
  const current = id == null ? null : await queryOneAsync(db, "SELECT * FROM proc_cost_centres WHERE id = ? AND tenant_id = ?", [Number(id), tenant]);
  if (id != null && !current) throw procurementNotFound("Cost centre", id);
  const code = current ? current.code : v.code(body.code, { fail: bad });
  const name = body.name === undefined ? current?.name || "" : v.text(body.name, { max: 200, label: "name", fail: bad });
  let budget = body.budget_minor === undefined ? current?.budget_minor ?? null : body.budget_minor;
  if (budget === "" || budget === null) budget = null;
  else if (!Number.isInteger(Number(budget)) || Number(budget) < 0) throw bad("budget_minor must be a whole number of minor units of zero or more");
  else budget = Number(budget);
  const currency = (await getSettings(db, tenant)).default_currency;
  const active = body.active === undefined ? current?.active ?? true : flag(body.active);
  const ts = nowIso();
  if (current) {
    await runAsync(db, "UPDATE proc_cost_centres SET name = ?, budget_minor = ?, budget_currency = ?, active = ?, updated_at = ? WHERE id = ?", [name, budget, budget == null ? "" : currency, active, ts, current.id]);
  } else {
    if (await queryOneAsync(db, "SELECT id FROM proc_cost_centres WHERE tenant_id = ? AND code = ?", [tenant, code])) throw procurementConflict(`Cost centre ${code} already exists`);
    id = Number((await runAsync(db, "INSERT INTO proc_cost_centres (tenant_id, code, name, budget_minor, budget_currency, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [tenant, code, name, budget, budget == null ? "" : currency, active, ts, ts])).lastInsertId);
  }
  await writeAuditAsync(db, { actor, action: current ? "procurement.cost_centre.update" : "procurement.cost_centre.create", resourceType: "proc_cost_centre", resourceId: id ?? current.id, ip, details: { code } });
  const row = await queryOneAsync(db, "SELECT * FROM proc_cost_centres WHERE id = ?", [Number(id ?? current.id)]);
  return publicCentre(row, row.budget_minor == null ? null : await committedMinor(db, tenant, row.id));
}

/** Load many cost centres at once (a file of code, name, budget); each is created or updated by its code. All are checked before any is saved. */
export async function importCentres(db, tenantId, body = {}, actor = null, ip = null) {
  const rows = Array.isArray(body.cost_centres) ? body.cost_centres : [];
  if (!rows.length) throw bad("cost_centres must be a list of { code, name, budget_minor }");
  if (rows.length > 2000) throw bad("Import at most 2000 cost centres at a time");
  rows.forEach((r, i) => {
    try { v.code(r.code, { fail: bad }); } catch (error) { throw bad(`Row ${i + 1}: ${error.message}`, { row: i + 1 }); }
  });
  for (const r of rows) {
    const existing = await queryOneAsync(db, "SELECT id FROM proc_cost_centres WHERE tenant_id = ? AND code = ?", [Number(tenantId), v.code(r.code, { fail: bad })]);
    await saveCentre(db, tenantId, r, actor, ip, existing?.id ?? null);
  }
  return { imported: rows.length };
}

// ── Delegations: a deputy for an approver, for a period ──────────────────────

const today = () => new Date().toISOString().slice(0, 10);
const publicDelegation = (r) => ({ id: Number(r.id), from_user_id: Number(r.from_user_id), to_user_id: Number(r.to_user_id), valid_from: r.valid_from, valid_to: r.valid_to, active: r.valid_from <= today() && today() <= r.valid_to });

export async function listDelegations(db, tenantId, actor) {
  const rows = await queryAllAsync(db, "SELECT * FROM proc_delegations WHERE tenant_id = ? AND (from_user_id = ? OR to_user_id = ?) ORDER BY valid_from DESC, id DESC", [Number(tenantId), Number(actor.id), Number(actor.id)]);
  return { items: rows.map(publicDelegation) };
}

/** The signed-in person names a deputy for themselves. */
export async function createDelegation(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("A user must be signed in");
  const to = Number(body.to_user_id);
  if (!Number.isInteger(to) || to === Number(actor.id)) throw bad("Choose another user as the deputy");
  if (!(await queryOneAsync(db, "SELECT id FROM users WHERE id = ?", [to]))) throw bad(`User ${to} does not exist`);
  const from = v.dateText(body.valid_from || today(), { label: "valid_from", fail: bad });
  const until = v.dateText(body.valid_to, { label: "valid_to", fail: bad });
  if (!until || until < from) throw bad("valid_to must be a date on or after valid_from");
  const made = await runAsync(db, "INSERT INTO proc_delegations (tenant_id, from_user_id, to_user_id, valid_from, valid_to, created_by) VALUES (?, ?, ?, ?, ?, ?)", [tenant, actor.id, to, from, until, actor.id]);
  await writeAuditAsync(db, { actor, action: "procurement.delegation.create", resourceType: "proc_delegation", resourceId: Number(made.lastInsertId), ip, details: { to_user_id: to, valid_from: from, valid_to: until } });
  return publicDelegation(await queryOneAsync(db, "SELECT * FROM proc_delegations WHERE id = ?", [Number(made.lastInsertId)]));
}

export async function deleteDelegation(db, tenantId, id, actor = null, ip = null) {
  const row = await queryOneAsync(db, "SELECT * FROM proc_delegations WHERE id = ? AND tenant_id = ? AND from_user_id = ?", [Number(id), Number(tenantId), Number(actor?.id)]);
  if (!row) throw procurementNotFound("Delegation", id);
  await runAsync(db, "DELETE FROM proc_delegations WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "procurement.delegation.delete", resourceType: "proc_delegation", resourceId: row.id, ip });
  return { deleted: true };
}

/** The people whose approval roles this user may use today (the approvers who named them as deputy). */
export async function delegatorsOf(db, tenantId, userId) {
  const rows = await queryAllAsync(db, "SELECT from_user_id FROM proc_delegations WHERE tenant_id = ? AND to_user_id = ? AND valid_from <= ? AND valid_to >= ?", [Number(tenantId), Number(userId), today(), today()]);
  return rows.map((r) => Number(r.from_user_id));
}
