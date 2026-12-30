// A project's progress and alerts (docs/superpowers/specs/2026-12-30-projects-design.md, "The project page"): its customer orders by status, its work
// orders done, in progress and late, the shortages that hold it and its dispatches; the open plan alerts that hit its customer orders and the
// corrections to its products. A plan alert raised on a project's orders also reaches the project's manager and team (deliverPlanAlertToProjects).
import { queryAllAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { findProject, projectRecipients } from "./projects.js";

const DONE = ["COMPLETED", "CLOSED"];
const today = () => new Date().toISOString().slice(0, 10);
const json = (v, fallback) => { if (v == null) return fallback; if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return fallback; } };

async function projectRow(db, tenantId, ref) {
  const row = await findProject(db, tenantId, ref);
  if (!row) throw new HttpError(404, `Project ${ref} not found`);
  return row;
}

async function orderNumbers(db, tenant, projectId) {
  return (await queryAllAsync(db, "SELECT number FROM ap_demand WHERE tenant_id = ? AND project_id = ?", [tenant, projectId])).map((r) => r.number);
}

async function openAlertsFor(db, tenant, numbers) {
  if (!numbers.length) return [];
  const alerts = await queryAllAsync(db, "SELECT id, severity, title, cause, impacted_json, created_at FROM plan_alerts WHERE tenant_id = ? AND status = 'open' ORDER BY created_at DESC", [tenant]);
  const mine = new Set(numbers);
  return alerts.filter((a) => (json(a.impacted_json, {}).customer_orders ?? []).some((n) => mine.has(n)));
}

export async function projectProgress(db, tenantId, projectRef) {
  const tenant = Number(tenantId);
  const project = await projectRow(db, tenant, projectRef);
  const pid = Number(project.id);
  const byStatus = Object.fromEntries((await queryAllAsync(db, "SELECT status, count(*) AS n FROM ap_demand WHERE tenant_id = ? AND project_id = ? GROUP BY status", [tenant, pid])).map((r) => [r.status, Number(r.n)]));
  const wos = await queryAllAsync(db, "SELECT status, due_date FROM mes_work_orders WHERE tenant_id = ? AND project_id = ? AND status <> 'CANCELLED'", [tenant, pid]);
  const now = today();
  const work_orders = {
    total: wos.length,
    done: wos.filter((w) => DONE.includes(w.status)).length,
    in_progress: wos.filter((w) => !DONE.includes(w.status) && w.status !== "DRAFT").length,
    late: wos.filter((w) => !DONE.includes(w.status) && w.due_date && String(w.due_date).slice(0, 10) < now).length,
  };
  const shortages = [];
  for (const a of await openAlertsFor(db, tenant, await orderNumbers(db, tenant, pid))) {
    for (const s of json(a.impacted_json, {}).shortages ?? []) shortages.push({ item: s.item, quantity: Number(s.quantity ?? 0), for_work_order: (s.customer_orders ?? []).join(", ") });
  }
  const dispatches = (await queryAllAsync(db, "SELECT number, status, planned_date FROM mes_dispatch_lists WHERE tenant_id = ? AND project_id = ? ORDER BY id", [tenant, pid])).map((d) => ({ number: d.number, status: d.status, planned_date: d.planned_date ? String(d.planned_date).slice(0, 10) : null }));
  return { orders: { by_status: byStatus }, work_orders, shortages, dispatches };
}

export async function projectAlerts(db, tenantId, projectRef) {
  const tenant = Number(tenantId);
  const project = await projectRow(db, tenant, projectRef);
  const items = (await openAlertsFor(db, tenant, await orderNumbers(db, tenant, Number(project.id)))).map((a) => ({ kind: "plan_alert", severity: a.severity, title: a.title, cause: a.cause, at: a.created_at, href: `/events/${a.id}` }));
  // the corrections to its products (one message per person was sent: shown once per change)
  const seen = new Set();
  for (const n of await queryAllAsync(db, "SELECT subject, body, created_at FROM notifications WHERE tenant_id = ? AND object_type = 'project' AND object_id = ? AND idempotency_key LIKE 'project-correction-%' ORDER BY created_at DESC", [tenant, String(project.id)])) {
    if (seen.has(n.subject)) continue;
    seen.add(n.subject);
    items.push({ kind: "correction", severity: "warning", title: n.subject, cause: n.body, at: n.created_at, href: `/projects/${project.number}` });
  }
  return { items };
}

/** A plan alert on customer orders of projects: their managers and teams get it in their inbox too (once each, with the planners' copy). */
export async function deliverPlanAlertToProjects(db, tenantId, { alertId, title, cause, severity, orders }) {
  const tenant = Number(tenantId);
  const numbers = [...new Set(orders ?? [])];
  if (!numbers.length) return { projects: [] };
  const projects = await queryAllAsync(db, `SELECT DISTINCT p.id, p.number FROM ap_demand d JOIN projects p ON p.id = d.project_id WHERE d.tenant_id = ? AND d.number IN (${numbers.map(() => "?").join(",")}) ORDER BY p.number`, [tenant, ...numbers]);
  const { deliverDirectAsync } = await import("../notifications/delivery.js");
  for (const p of projects) {
    for (const u of await projectRecipients(db, tenant, p.id)) {
      try {
        await deliverDirectAsync(db, { user: u, tenantId: tenant, subject: title, body: cause, priority: severity === "critical" ? "high" : "normal", objectType: "plan_alert", objectId: String(alertId), objectName: title, deepLink: `/events/${alertId}`, idempotencyKey: `plan-alert-${alertId}-${u.id}` });
      } catch { /* the alert stands even when an inbox cannot be written */ }
    }
  }
  return { projects: projects.map((p) => p.number) };
}
