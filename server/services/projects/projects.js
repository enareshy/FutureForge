// The project record (docs/superpowers/specs/2026-12-30-projects-design.md): a customer contract that sales opens first. It has a number
// (PRJ-000001 per customer), a customer, a contract number, dates, a project manager and a team (who get its alerts), and a status:
//
//   ENQUIRY -> QUOTED -> WON -> IN_PRODUCTION -> DELIVERED -> CLOSED          (LOST or CANCELLED from any open status, with a reason)
//
// The moves up to DELIVERED are made by the records (a quote sent, a quote won, a work order released, the last order delivered: advanceProject,
// forward only); closing, losing and cancelling are by hand. A closed, lost or cancelled project takes no new project-owned record
// (requireOpenProject). Everyone may read every project; department rules apply as to every record.
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { defaultOwnerOrg, guardCreate, guardRecord, listFilter } from "../access-control/engine.js";
import { resolveConfigAsync } from "../config.js";
import { FORWARD, OPEN_STATUSES, PROJECT_OBJECT, PROJECT_STATUSES, PROJECTS_RESOURCES as R } from "./constants.js";
import { publishProjectEvent } from "./events.js";

const bad = (message, details) => new HttpError(422, message, details);
const isId = (ref) => /^[0-9]+$/.test(String(ref ?? "").trim());
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function text(value, { label, max = 200, required = false }) {
  const s = value == null ? "" : String(value).trim();
  if (required && !s) throw bad(`${label} is required`);
  if (s.length > max) throw bad(`${label} is too long (${max} characters at most)`);
  return s;
}

function date(value, label) {
  if (value == null || value === "") return null;
  const s = String(value).slice(0, 10);
  if (!DATE.test(s) || Number.isNaN(Date.parse(s))) throw bad(`${label} must be a date like 2027-03-31`);
  return s;
}

const dayOf = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

async function tenantUser(db, tenantId, userId, label) {
  if (userId == null || userId === "") return null;
  const row = await queryOneAsync(db, "SELECT id FROM users WHERE id = ? AND (tenant_id = ? OR organization_id = ?) AND status = 'active'", [Number(userId), Number(tenantId), Number(tenantId)]);
  if (!row) throw bad(`${label} is not an active user of this customer`);
  return Number(row.id);
}

/**
 * The people a project's manager and team are chosen from: the customer's active users, by the same rule a manager or member is checked with
 * (tenantUser). Names only. `q` searches the name and the user name.
 */
export async function listPeople(db, tenantId, { q } = {}) {
  const tenant = Number(tenantId);
  const params = [tenant, tenant];
  let search = "";
  const term = String(q ?? "").trim().toLowerCase();
  if (term) {
    search = " AND (lower(coalesce(display_name, '')) LIKE ? OR lower(username) LIKE ?)";
    params.push(`%${term}%`, `%${term}%`);
  }
  const rows = await queryAllAsync(db, `SELECT id, username, display_name FROM users WHERE (tenant_id = ? OR organization_id = ?) AND status = 'active'${search} ORDER BY lower(coalesce(display_name, username)), id LIMIT 500`, params);
  return { items: rows.map((r) => ({ user_id: Number(r.id), name: r.display_name || r.username, username: r.username })) };
}

/** The customers that have projects, with how many each, in name order (for the list's customer filter). */
export async function listCustomers(db, tenantId) {
  const rows = await queryAllAsync(db, "SELECT customer, count(*) AS n FROM projects WHERE tenant_id = ? GROUP BY customer", [Number(tenantId)]);
  const items = rows.map((r) => ({ customer: r.customer, projects: Number(r.n) }));
  items.sort((a, b) => a.customer.localeCompare(b.customer));
  return { items };
}

/** The people who manage or are on at least one of the customer's projects (for the list's team member filter; the list shows these names already). */
export async function listTeamMembers(db, tenantId) {
  const rows = await queryAllAsync(db, `SELECT DISTINCT u.id, u.username, u.display_name FROM users u WHERE u.id IN (
      SELECT p.manager_user_id FROM projects p WHERE p.tenant_id = ? AND p.manager_user_id IS NOT NULL
      UNION SELECT m.user_id FROM project_members m JOIN projects p ON p.id = m.project_id WHERE p.tenant_id = ?)`, [Number(tenantId), Number(tenantId)]);
  const items = rows.map((r) => ({ user_id: Number(r.id), name: r.display_name || r.username, username: r.username }));
  items.sort((a, b) => a.name.localeCompare(b.name) || a.user_id - b.user_id);
  return { items };
}

const SELECT = `SELECT p.*, u.display_name AS manager_name FROM projects p LEFT JOIN users u ON u.id = p.manager_user_id`;

async function membersOf(db, ids) {
  if (!ids.length) return new Map();
  const rows = await queryAllAsync(db, `SELECT m.project_id, u.id AS user_id, u.display_name FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id IN (${ids.map(() => "?").join(",")}) ORDER BY u.display_name`, ids);
  const out = new Map();
  for (const r of rows) {
    if (!out.has(Number(r.project_id))) out.set(Number(r.project_id), []);
    out.get(Number(r.project_id)).push({ user_id: Number(r.user_id), name: r.display_name });
  }
  return out;
}

function publicProject(row, members = []) {
  return {
    id: Number(row.id),
    number: row.number,
    name: row.name,
    customer: row.customer,
    contract_ref: row.contract_ref || "",
    start_date: dayOf(row.start_date),
    due_date: dayOf(row.due_date),
    status: row.status,
    status_reason: row.status_reason || "",
    manager: row.manager_user_id == null ? null : { user_id: Number(row.manager_user_id), name: row.manager_name },
    members,
    notes: row.notes || "",
    organization_id: row.organization_id == null ? null : Number(row.organization_id),
    closed_at: row.closed_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function out(db, id) {
  const row = await queryOneAsync(db, `${SELECT} WHERE p.id = ?`, [Number(id)]);
  return publicProject(row, (await membersOf(db, [Number(row.id)])).get(Number(row.id)) ?? []);
}

/** The project row by id or number, in this customer (null when there is none). */
export async function findProject(db, tenantId, ref) {
  const key = String(ref ?? "").trim();
  if (!key) return null;
  return isId(key)
    ? await queryOneAsync(db, "SELECT * FROM projects WHERE id = ? AND tenant_id = ?", [Number(key), Number(tenantId)])
    : await queryOneAsync(db, "SELECT * FROM projects WHERE number = ? AND tenant_id = ?", [key.toUpperCase(), Number(tenantId)]);
}

async function requireRow(db, tenantId, ref, action = "read") {
  const row = await findProject(db, tenantId, ref);
  if (!row) throw new HttpError(404, `Project ${ref} not found`);
  await guardRecord(db, { tenantId, resource: R.projects, action, objectType: PROJECT_OBJECT, row });
  return row;
}

/** A project that may take new records: refused as 422 when unknown (or another customer's), 409 when closed, lost or cancelled. */
export async function requireOpenProject(db, tenantId, ref) {
  const row = await findProject(db, tenantId, ref);
  if (!row) throw bad(`Unknown project ${ref}`);
  if (!OPEN_STATUSES.includes(row.status)) throw new HttpError(409, `${row.number} is ${row.status.toLowerCase()}`, { status: row.status });
  return row;
}

async function projectsRequired(db, tenantId) {
  try {
    const c = await resolveConfigAsync(db, "projects.required", { tenantId: Number(tenantId) });
    return c.value === true || c.value === "1" || c.value === "true" || c.value === 1;
  } catch {
    return false;
  }
}

/**
 * The project a new record is for: body.project_id or body.project (id or number). A given project must be open; none given is refused when the
 * customer's setting projects.required is on (kind names the record in the message), else the record has no project.
 */
export async function projectForCreate(db, tenantId, body = {}, { kind = "record" } = {}) {
  const ref = body.project_id ?? body.project ?? null;
  if (ref != null && String(ref).trim() !== "") return Number((await requireOpenProject(db, tenantId, ref)).id);
  if (await projectsRequired(db, tenantId)) throw bad(`Choose the project this ${kind} is for`, { reason: "project_required" });
  return null;
}

async function setMembersRows(db, tenantId, projectId, userIds) {
  const ids = [];
  for (const u of [...new Set((userIds ?? []).map(Number))]) ids.push(await tenantUser(db, tenantId, u, `Team member ${u}`));
  await runAsync(db, "DELETE FROM project_members WHERE project_id = ?", [projectId]);
  for (const u of ids) await runAsync(db, "INSERT INTO project_members (project_id, user_id) VALUES (?, ?)", [projectId, u]);
}

export async function createProject(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const name = text(body.name, { label: "name", required: true });
  const customer = text(body.customer, { label: "customer", required: true });
  const contract = text(body.contract_ref, { label: "contract_ref", max: 100 });
  const start = date(body.start_date, "start_date");
  const due = date(body.due_date, "due_date");
  if (start && due && due < start) throw bad("due_date must not be before start_date");
  const manager = await tenantUser(db, tenant, body.manager_user_id, "The project manager");
  const owner = defaultOwnerOrg(body.organization_id);
  await guardCreate(db, { tenantId: tenant, resource: R.projects, ownerOrg: owner });
  let id = null;
  for (let attempt = 0; attempt < 6 && id == null; attempt += 1) {
    try {
      id = await transactionAsync(db, async () => {
        const seq = Number((await queryOneAsync(db, "SELECT COALESCE(MAX(seq), 0) AS m FROM projects WHERE tenant_id = ?", [tenant])).m) + 1;
        const made = await runAsync(
          db,
          "INSERT INTO projects (tenant_id, organization_id, seq, number, name, customer, contract_ref, start_date, due_date, manager_user_id, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [tenant, owner, seq, `PRJ-${String(seq).padStart(6, "0")}`, name, customer, contract, start, due, manager, text(body.notes, { label: "notes", max: 4000 }), actor?.id ?? null]
        );
        const projectId = Number(made.lastInsertId);
        await setMembersRows(db, tenant, projectId, body.members);
        return projectId;
      });
    } catch (error) {
      if (!/unique|duplicate/i.test(String(error?.message))) throw error;
    }
  }
  if (id == null) throw new HttpError(409, "Could not number the project; try again");
  const result = await out(db, id);
  await writeAuditAsync(db, { actor, action: "projects.project.create", resourceType: PROJECT_OBJECT, resourceId: id, ip, details: { number: result.number, customer } });
  await publishProjectEvent(db, { eventType: "ProjectCreated", id, tenantId: tenant, organizationId: owner, payload: { event: "project.created", number: result.number, customer, status: result.status } }, actor);
  return result;
}

export async function getProject(db, tenantId, ref) {
  const row = await requireRow(db, tenantId, ref);
  return out(db, row.id);
}

export async function listProjects(db, tenantId, { status, q, customer, mine, person, page = 1, pageSize = 50 } = {}, actor = null) {
  const clauses = ["p.tenant_id = ?"];
  const params = [Number(tenantId)];
  if (status) {
    const wanted = String(status).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (wanted.some((s) => !PROJECT_STATUSES.includes(s))) throw bad(`status must be one of ${PROJECT_STATUSES.join(", ")}`);
    clauses.push(`p.status IN (${wanted.map(() => "?").join(",")})`);
    params.push(...wanted);
  }
  if (q) {
    clauses.push("(p.number ILIKE ? OR p.name ILIKE ? OR p.customer ILIKE ? OR p.contract_ref ILIKE ?)");
    const like = `%${String(q).trim()}%`;
    params.push(like, like, like, like);
  }
  // one customer, by its exact name with capitals ignored (a % or _ in it is a character, not a wildcard)
  if (customer) {
    clauses.push("lower(p.customer) = lower(?)");
    params.push(String(customer).trim());
  }
  if (mine && ["1", "true", "yes"].includes(String(mine).toLowerCase()) && actor?.id) {
    clauses.push("(p.manager_user_id = ? OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = ?))");
    params.push(Number(actor.id), Number(actor.id));
  }
  // the projects a person is on: as their manager or on their team
  if (person != null && person !== "") {
    const who = Number(person);
    if (!Number.isInteger(who) || who <= 0) throw bad("person must be a user id");
    clauses.push("(p.manager_user_id = ? OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = ?))");
    params.push(who, who);
  }
  const access = await listFilter(db, { tenantId, resource: R.projects, objectType: PROJECT_OBJECT, orgColumn: "p.organization_id", idColumn: "p.id" });
  if (access) {
    clauses.push(access.sql);
    params.push(...access.params);
  }
  const size = Math.min(200, Math.max(1, Number(pageSize) || 50));
  const at = Math.max(1, Number(page) || 1);
  const where = clauses.join(" AND ");
  const total = Number((await queryOneAsync(db, `SELECT COUNT(*) AS c FROM projects p WHERE ${where}`, params)).c);
  const rows = await queryAllAsync(db, `${SELECT} WHERE ${where} ORDER BY p.seq DESC LIMIT ? OFFSET ?`, [...params, size, (at - 1) * size]);
  const members = await membersOf(db, rows.map((r) => Number(r.id)));
  return { items: rows.map((r) => publicProject(r, members.get(Number(r.id)) ?? [])), total, page: at, page_size: size };
}

async function changed(db, tenant, row, details, actor, ip) {
  await writeAuditAsync(db, { actor, action: "projects.project.update", resourceType: PROJECT_OBJECT, resourceId: row.id, ip, details: { number: row.number, ...details } });
  await publishProjectEvent(db, { eventType: "ProjectChanged", id: Number(row.id), tenantId: tenant, organizationId: row.organization_id, payload: { event: "project.changed", number: row.number, ...details } }, null);
}

export async function updateProject(db, tenantId, ref, patch = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  const next = {
    name: patch.name !== undefined ? text(patch.name, { label: "name", required: true }) : row.name,
    customer: patch.customer !== undefined ? text(patch.customer, { label: "customer", required: true }) : row.customer,
    contract_ref: patch.contract_ref !== undefined ? text(patch.contract_ref, { label: "contract_ref", max: 100 }) : row.contract_ref,
    start_date: patch.start_date !== undefined ? date(patch.start_date, "start_date") : dayOf(row.start_date),
    due_date: patch.due_date !== undefined ? date(patch.due_date, "due_date") : dayOf(row.due_date),
    manager_user_id: patch.manager_user_id !== undefined ? await tenantUser(db, tenant, patch.manager_user_id, "The project manager") : row.manager_user_id,
    notes: patch.notes !== undefined ? text(patch.notes, { label: "notes", max: 4000 }) : row.notes,
  };
  if (next.start_date && next.due_date && next.due_date < next.start_date) throw bad("due_date must not be before start_date");
  await runAsync(db, "UPDATE projects SET name = ?, customer = ?, contract_ref = ?, start_date = ?, due_date = ?, manager_user_id = ?, notes = ?, updated_at = now() WHERE id = ?",
    [next.name, next.customer, next.contract_ref, next.start_date, next.due_date, next.manager_user_id, next.notes, row.id]);
  await changed(db, tenant, row, { fields: Object.keys(patch) }, actor, ip);
  return out(db, row.id);
}

export async function setMembers(db, tenantId, ref, userIds = [], actor = null, ip = null) {
  const tenant = Number(tenantId);
  const row = await requireRow(db, tenant, ref, "update");
  if (!Array.isArray(userIds)) throw bad("user_ids must be a list");
  await transactionAsync(db, () => setMembersRows(db, tenant, Number(row.id), userIds));
  await changed(db, tenant, row, { team: userIds.length }, actor, ip);
  return out(db, row.id);
}

async function moveTo(db, tenant, row, to, reason, actor, ip) {
  const claimed = await runAsync(db, `UPDATE projects SET status = ?, status_reason = ?, closed_at = ${to === "CLOSED" ? "now()" : "closed_at"}, updated_at = now() WHERE id = ? AND status = ?`, [to, reason, row.id, row.status]);
  if (!claimed.changes) throw new HttpError(409, `${row.number} was changed by someone else; open it again`);
  await writeAuditAsync(db, { actor, action: "projects.project.status", resourceType: PROJECT_OBJECT, resourceId: row.id, ip, details: { number: row.number, from: row.status, to, reason } });
  await publishProjectEvent(db, { eventType: "ProjectStatusChanged", id: Number(row.id), tenantId: tenant, organizationId: row.organization_id, payload: { event: "project.status", number: row.number, from: row.status, to } }, actor);
}

/** Close, lose or cancel a project by hand. Lost and cancelled need a reason; an already closed, lost or cancelled project stays as it is. */
export async function moveProject(db, tenantId, ref, to, { reason } = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  const target = String(to).toUpperCase();
  if (!["CLOSED", "LOST", "CANCELLED"].includes(target)) throw bad("A project is closed, lost or cancelled by hand; the other moves follow its records");
  const row = await requireRow(db, tenant, ref, "read");
  if (!OPEN_STATUSES.includes(row.status)) throw new HttpError(409, `${row.number} is already ${row.status.toLowerCase()}`, { status: row.status });
  const why = text(reason, { label: "reason", max: 500, required: target !== "CLOSED" });
  await moveTo(db, tenant, row, target, why, actor, ip);
  return out(db, row.id);
}

/** A record moved the project on (a quote sent or won, a work order released, the last order delivered): forward only, never back. */
export async function advanceProject(db, tenantId, projectId, to, actor = null) {
  if (projectId == null) return null;
  const row = await queryOneAsync(db, "SELECT * FROM projects WHERE id = ? AND tenant_id = ?", [Number(projectId), Number(tenantId)]);
  if (!row || !FORWARD.includes(row.status) || FORWARD.indexOf(row.status) >= FORWARD.indexOf(to)) return null;
  await moveTo(db, Number(tenantId), row, to, "", actor, null).catch(() => undefined);
  return to;
}

/** Who gets a project's alerts: its manager and team, active users. */
export async function projectRecipients(db, tenantId, projectId) {
  return queryAllAsync(
    db,
    `SELECT DISTINCT u.id, u.username, u.email, u.tenant_id FROM users u WHERE u.status = 'active' AND (u.id = (SELECT manager_user_id FROM projects WHERE id = ? AND tenant_id = ?)
       OR u.id IN (SELECT user_id FROM project_members WHERE project_id = ?))`,
    [Number(projectId), Number(tenantId), Number(projectId)]
  );
}

/**
 * Has everything the project's customers ordered been delivered? Per item: the quantity on the project's delivered dispatch lists covers the
 * quantity of its customer orders that are not cancelled. (Customer orders are not marked done by deliveries, so the dispatch lists decide.)
 */
export async function deliveredInFull(db, tenantId, projectId) {
  const ordered = await queryAllAsync(db, "SELECT item_id, SUM(quantity) AS q FROM ap_demand WHERE tenant_id = ? AND project_id = ? AND status <> 'CANCELLED' GROUP BY item_id", [Number(tenantId), Number(projectId)]);
  if (!ordered.length) return false;
  const shipped = await queryAllAsync(
    db,
    `SELECT w.item_id, SUM(l.quantity) AS q FROM mes_dispatch_lists d JOIN mes_dispatch_lines l ON l.dispatch_list_id = d.id JOIN mes_work_orders w ON w.id = l.work_order_id
      WHERE d.tenant_id = ? AND d.project_id = ? AND d.status = 'DELIVERED' GROUP BY w.item_id`,
    [Number(tenantId), Number(projectId)]
  );
  const got = new Map(shipped.map((s) => [Number(s.item_id), Number(s.q)]));
  return ordered.every((o) => (got.get(Number(o.item_id)) ?? 0) + 1e-9 >= Number(o.q));
}
