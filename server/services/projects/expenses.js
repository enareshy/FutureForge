// Other direct costs of a project (docs/superpowers/specs/2026-12-30-projects-design.md, "Cost"): subcontracting, freight, travel, commissioning
// and other, each with its date, description, amount and supplier, optionally a supplier invoice or a file. A planned one counts in the planned cost
// only. Recorded by a person with iam.projects.expenses create, or by the project's own manager; a closed, lost or cancelled project takes none.
// A recorded expense is corrected with a new entry; a planned one (or one recorded today by the same person) may be removed.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { checkPermissionAsync } from "../authorization.js";
import { EXPENSE_KINDS, OPEN_STATUSES, PROJECT_OBJECT, PROJECTS_RESOURCES as R } from "./constants.js";
import { publishProjectEvent } from "./events.js";
import { findProject } from "./projects.js";

const bad = (message) => new HttpError(422, message);

async function projectRow(db, tenantId, ref) {
  const row = await findProject(db, tenantId, ref);
  if (!row) throw new HttpError(404, `Project ${ref} not found`);
  return row;
}

async function mayRecord(db, actor, project, action) {
  if (!actor?.id) return false;
  if (project.manager_user_id != null && Number(project.manager_user_id) === Number(actor.id)) return true;
  return Boolean((await checkPermissionAsync(db, { id: actor.id }, R.expenses, action))?.allowed);
}

const day = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

export function publicExpense(r) {
  return {
    id: Number(r.id),
    spent_on: day(r.spent_on),
    kind: r.kind,
    description: r.description,
    amount: Number(r.amount),
    supplier: r.supplier || "",
    invoice_id: r.invoice_id == null ? null : Number(r.invoice_id),
    invoice_number: r.invoice_number ?? null,
    file_id: r.file_id == null ? null : Number(r.file_id),
    planned: r.planned === true,
    created_by: r.created_by_name ?? null,
    created_at: r.created_at,
  };
}

const SELECT = "SELECT e.*, i.number AS invoice_number, u.display_name AS created_by_name FROM project_expenses e LEFT JOIN proc_invoices i ON i.id = e.invoice_id LEFT JOIN users u ON u.id = e.created_by";

export async function addExpense(db, tenantId, projectRef, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const project = await projectRow(db, tenant, projectRef);
  if (!(await mayRecord(db, actor, project, "create"))) throw new HttpError(403, "Forbidden", { reason: "Only finance, the planning head or the project's manager record its costs", resource: R.expenses, action: "create" });
  if (!OPEN_STATUSES.includes(project.status)) throw new HttpError(409, `${project.number} is ${project.status.toLowerCase()}`, { status: project.status });
  const kind = String(body.kind ?? "").trim().toUpperCase();
  if (!EXPENSE_KINDS.includes(kind)) throw bad(`kind must be one of ${EXPENSE_KINDS.join(", ")}`);
  const description = String(body.description ?? "").trim();
  if (!description) throw bad("description is required");
  if (description.length > 500) throw bad("description is too long (500 characters at most)");
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e12) throw bad("amount must be a number of 0 or more");
  if (Math.round(amount * 100) !== Math.round(amount * 10000) / 100) throw bad("amount has at most two decimals");
  const spent = String(body.spent_on ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(spent) || Number.isNaN(Date.parse(spent))) throw bad("spent_on must be a date like 2027-03-31");
  let invoiceId = null;
  if (body.invoice != null && String(body.invoice).trim() !== "") {
    const ref = String(body.invoice).trim();
    const inv = /^[0-9]+$/.test(ref)
      ? await queryOneAsync(db, "SELECT id FROM proc_invoices WHERE id = ? AND tenant_id = ?", [Number(ref), tenant])
      : await queryOneAsync(db, "SELECT id FROM proc_invoices WHERE number = ? AND tenant_id = ?", [ref.toUpperCase(), tenant]);
    if (!inv) throw bad(`Unknown supplier invoice ${ref}`);
    invoiceId = Number(inv.id);
  }
  const made = await runAsync(
    db,
    "INSERT INTO project_expenses (tenant_id, project_id, spent_on, kind, description, amount, supplier, invoice_id, file_id, planned, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [tenant, project.id, spent, kind, description, Math.round(amount * 100) / 100, String(body.supplier ?? "").trim().slice(0, 200), invoiceId, body.file_id == null || body.file_id === "" ? null : Number(body.file_id), body.planned === true, actor?.id ?? null]
  );
  const id = Number(made.lastInsertId);
  await writeAuditAsync(db, { actor, action: "projects.expense.record", resourceType: PROJECT_OBJECT, resourceId: project.id, ip, details: { number: project.number, kind, amount, planned: body.planned === true } });
  await publishProjectEvent(db, { eventType: "ProjectExpenseRecorded", id: Number(project.id), tenantId: tenant, organizationId: project.organization_id, payload: { event: "project.expense", number: project.number, kind, amount, planned: body.planned === true } }, actor);
  return publicExpense(await queryOneAsync(db, `${SELECT} WHERE e.id = ?`, [id]));
}

export async function listExpenses(db, tenantId, projectRef) {
  const project = await projectRow(db, tenantId, projectRef);
  const rows = await queryAllAsync(db, `${SELECT} WHERE e.project_id = ? ORDER BY e.spent_on DESC, e.id DESC`, [project.id]);
  return { items: rows.map(publicExpense) };
}

export async function removeExpense(db, tenantId, projectRef, id, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const project = await projectRow(db, tenant, projectRef);
  if (!(await mayRecord(db, actor, project, "update"))) throw new HttpError(403, "Forbidden", { resource: R.expenses, action: "update" });
  const row = await queryOneAsync(db, "SELECT * FROM project_expenses WHERE id = ? AND project_id = ?", [Number(id), project.id]);
  if (!row) throw new HttpError(404, "Expense not found");
  const sameDay = new Date(row.created_at).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10) && Number(row.created_by) === Number(actor?.id);
  if (row.planned !== true && !sameDay) throw new HttpError(409, "Recorded expenses are corrected with a new entry");
  await runAsync(db, "DELETE FROM project_expenses WHERE id = ?", [row.id]);
  await writeAuditAsync(db, { actor, action: "projects.expense.remove", resourceType: PROJECT_OBJECT, resourceId: project.id, ip, details: { number: project.number, expense: Number(row.id), amount: Number(row.amount) } });
  return { removed: Number(row.id) };
}
