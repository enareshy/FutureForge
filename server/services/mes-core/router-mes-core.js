// MES core API. Mounted by app.js behind the standard chain: authentication, usage metering, the customer's module
// licence and the installation entitlement. Inside the router, the scoped guard lets department users reach their own
// records; the services make the precise per-record decision (docs/ACCESS_MANAGEMENT.md).
//
//   GET    /factory/tree                     the factory as a nested tree (what the caller may read)
//   GET    /factory/nodes                    list (type, parent_id, root, status, q, page, pageSize)
//   POST   /factory/nodes                    create a site, area, floor, line or cell
//   GET    /factory/nodes/:ref               by id or code
//   PATCH  /factory/nodes/:ref               change, move (parent_id), hand to another department (organization_id)
//   DELETE /factory/nodes/:ref               only when it has no children and no resources
//   GET    /resources                        list (type, status, node_id [+ include_descendants], q, calibration_due_before)
//   POST   /resources                        create a machine, tool, fixture, gauge, operator or other
//   GET    /resources/:ref  PATCH  DELETE
//   GET    /process-plans                    list (status, code, q, mbom_revision_id, latest_only=true)
//   POST   /process-plans                    create revision 1 of a plan (draft); links to an MBOM revision and optionally a BOP
//   GET    /process-plans/:ref               id, CODE (latest revision) or CODE@2; with totals and the revision list
//   PATCH  /process-plans/:ref  DELETE       a draft only
//   POST   /process-plans/:ref/release       draft -> released (?require_coverage=true also needs every MBOM line assigned)
//   POST   /process-plans/:ref/revise        new draft revision as a copy of the latest
//   POST   /process-plans/:ref/obsolete      released or superseded -> obsolete
//   GET    /process-plans/:ref/coverage      MBOM lines assigned / not assigned to an operation
//   GET/POST /process-plans/:ref/operations  GET/PATCH/DELETE .../operations/:op (id or code)
//   POST   .../operations/:op/resources  DELETE .../resources/:id     what the operation needs
//   POST   .../operations/:op/materials  DELETE .../materials/:id     MBOM lines it consumes
//   GET    /work-orders                      list (status, q, plan_id, priority, due_before, due_after)
//   POST   /work-orders                      create from a released plan revision (plan, quantity, due_date, priority ...)
//   GET    /work-orders/:ref                 id or number; with the plan revision, operations and planned minutes
//   PATCH  /work-orders/:ref  DELETE         change (a draft fully, a released one: priority, due date, description); delete a draft
//   GET/POST /dispatch-lists  ... /lines /release /reopen /dispatch /deliver /cancel, GET /dispatch-forms, GET /dispatch-lists/:ref/form[?customer=], PUT /dispatch-lists/:ref/form-values (the customer's own form, D7), GET /work-orders/:ref/finished-goods (finished goods and their dispatch lists, FR-026)
//   GET/POST /service/requests  ... /plan /start /actions /complete /cancel, GET /service/report, GET /serials/:ref/as-maintained (service and maintenance;
//   a request is for a finished unit, serial_id or item + serial_number, or for a machine, resource_id or machine code)
//   POST   /work-orders/:ref/release         draft -> released
//   POST   /work-orders/:ref/cancel          draft or released -> cancelled (reason required)
//   GET/POST /factory/nodes/:ref/shifts      shift calendar of a node (weekdays, start_time, end_time, break_minutes); PATCH/DELETE .../shifts/:shift
//   GET/POST /factory/nodes/:ref/calendar-exceptions   closed dates; DELETE .../calendar-exceptions/:date
//   GET    /factory/nodes/:ref/calendar      the working windows the node works to over a range (from, to)
//   GET/POST /resources/:ref/bookings        a resource's bookings (maintenance / unavailable by hand); DELETE .../bookings/:id
//   GET    /resources/:ref/capacity          per day: available, job, blocked and free minutes
//   POST   /work-orders/:ref/operations/:op/schedule    start (and end, resource_ids, allow_overlap): book it; again = move
//   DELETE /work-orders/:ref/operations/:op/schedule    unschedule
//   GET    /work-orders/:ref/operations/:op/readiness   what is assigned against what the plan needs
//   GET    /dispatch                         the operations to run in a range (from, to, node_id, resource_id)
//   GET    /my-work                          the signed-in operator's operations: material, machine, work centre, instructions
//   POST   /work-orders/:ref/operations/:op/executions   start (kind NORMAL or REWORK; override_reason for a supervisor override)
//   GET    /work-orders/:ref/operations/:op/executions   the executions of the operation and where its quantities stand
//   POST   /executions/:id/end               end: accepted, rejected (+ reject_reason), complete / short_close_reason
//   GET    /executions, /executions/:id      list (status, overdue=true, operator, work_order, operation, from, to) and read
//   GET    /operators/utilization            per operator: run, available and idle time, utilization (from, to)
//   GET    /layouts/sites, /layouts/library[/:key/model], /layouts/site/:ref/published, /layouts/:id[/versions]   factory layouts (D8)
//   POST   /layouts/site/:ref/draft  PUT /layouts/:id  POST /layouts/:id/publish  DELETE /layouts/:id   draft, save, publish, discard
//   POST   /layouts/library (GLB body)  DELETE /layouts/library/:key   a customer's own parts (MES administrator)
import { deleteChangeover, listChangeovers, saveChangeover } from "./planner/changeovers.js";
import { createScopedGuard } from "../access-control/guard.js";
import { MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import * as Bookings from "./bookings.js";
import * as Assignments from "./assignments.js";
import * as PlanProfiles from "./planner/profiles.js";
import * as PlanRuns from "./planner/runs.js";
import * as PlanOps from "./planner/operations.js";
import { getPlanningSettings, updatePlanningSettings } from "./planner/settings.js";
import * as Calendar from "./calendar.js";
import * as Execution from "./execution.js";
import * as Factory from "./factory.js";
import * as Genealogy from "./genealogy.js";
import * as Identities from "./identities.js";
import * as Intake from "./intake.js";
import * as Inventory from "./inventory.js";
import * as StockIdentity from "./stock-identity.js";
import * as Terminal from "./terminal.js";
import * as Tracking from "./tracking.js";
import * as Operations from "./operations.js";
import * as Pauses from "./pauses.js";
import * as Plans from "./plans.js";
import * as Quality from "./quality.js";
import * as Resources from "./resources.js";
import * as Signoff from "./signoff.js";
import * as Scheduling from "./scheduling.js";
import * as Wip from "./wip.js";
import * as Analytics from "./analytics.js";
import * as Service from "./service.js";
import { mountCoreProcurementRoutes } from "../procurement/routes-core.js";
import * as Dispatch from "./dispatch-lists.js";
import * as DispatchForms from "./dispatch-forms.ts";
import { HttpError } from "../../validation.js";
import { resolveConfigAsync } from "../config.js";
import * as World from "./world.ts";
import * as Living from "./living.ts";
import * as FloorPlan from "./floor-plan.ts";
import * as Layouts from "./layouts.ts";
import * as LayoutLibrary from "./layout-library.ts";
import * as Configuration from "./configuration.js";
import * as Steps from "./steps.js";
import * as WoDocuments from "./work-order-documents.js";
import * as WorkOrders from "./work-orders.js";

export function createMesCoreRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);
  const tenantOf = (req) => req.tenantId ?? null;
  const nodes = (action) => [authAsync, scoped(R.factory, OBJECT_TYPES.node, action)];
  const plans = (action) => [authAsync, scoped(R.plans, OBJECT_TYPES.plan, action)];
  const workOrders = (action) => [authAsync, scoped(R.workOrders, OBJECT_TYPES.workOrder, action)];
  const exec = (action) => [authAsync, scoped(R.execution, OBJECT_TYPES.execution, action)];
  const resources = (action) => [authAsync, scoped(R.resources, OBJECT_TYPES.resource, action)];

  router.get(
    "/health",
    authAsync,
    scoped(R.overview, undefined, "read"),
    wrap(async (_req, res) => res.json({ status: "ok", source_module: SOURCE_MODULE }))
  );

  // ── Factory structure ──────────────────────────────────────────────────────
  router.get("/factory/tree", ...nodes("read"), wrap(async (req, res) => res.json(await Factory.factoryTree(db, { tenantId: tenantOf(req), rootRef: req.query.root }))));
  router.get(
    "/factory/nodes",
    ...nodes("read"),
    wrap(async (req, res) =>
      res.json(
        await Factory.listNodes(db, {
          tenantId: tenantOf(req),
          type: req.query.type,
          parentId: req.query.parent_id,
          root: req.query.root,
          status: req.query.status,
          q: req.query.q,
          page: req.query.page,
          pageSize: req.query.pageSize ?? req.query.page_size,
        })
      )
    )
  );
  router.post("/factory/nodes", ...nodes("create"), wrap(async (req, res) => res.status(201).json(await Factory.createNode(db, tenantOf(req), req.body || {}, req.actor, req.ip))));
  router.get("/factory/nodes/:ref", ...nodes("read"), wrap(async (req, res) => res.json(await Factory.getNode(db, tenantOf(req), req.params.ref))));
  router.patch("/factory/nodes/:ref", ...nodes("update"), wrap(async (req, res) => res.json(await Factory.updateNode(db, tenantOf(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.delete("/factory/nodes/:ref", ...nodes("delete"), wrap(async (req, res) => res.json(await Factory.deleteNode(db, tenantOf(req), req.params.ref, req.actor, req.ip))));

  // ── Resources ──────────────────────────────────────────────────────────────
  router.get(
    "/resources",
    ...resources("read"),
    wrap(async (req, res) =>
      res.json(
        await Resources.listResources(db, {
          tenantId: tenantOf(req),
          type: req.query.type,
          status: req.query.status,
          nodeId: req.query.node_id,
          includeDescendants: req.query.include_descendants,
          q: req.query.q,
          calibrationDueBefore: req.query.calibration_due_before,
          page: req.query.page,
          pageSize: req.query.pageSize ?? req.query.page_size,
        })
      )
    )
  );
  router.post("/resources", ...resources("create"), wrap(async (req, res) => res.status(201).json(await Resources.createResource(db, tenantOf(req), req.body || {}, req.actor, req.ip))));
  router.get("/resources/:ref", ...resources("read"), wrap(async (req, res) => res.json(await Resources.getResource(db, tenantOf(req), req.params.ref))));
  router.patch("/resources/:ref", ...resources("update"), wrap(async (req, res) => res.json(await Resources.updateResource(db, tenantOf(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.delete("/resources/:ref", ...resources("delete"), wrap(async (req, res) => res.json(await Resources.deleteResource(db, tenantOf(req), req.params.ref, req.actor, req.ip))));

  // ── Process plans and operations ───────────────────────────────────────────
  const A = (req) => [db, tenantOf(req)];
  router.get(
    "/process-plans",
    ...plans("read"),
    wrap(async (req, res) =>
      res.json(
        await Plans.listPlans(db, {
          tenantId: tenantOf(req),
          status: req.query.status,
          code: req.query.code,
          q: req.query.q,
          mbomRevisionId: req.query.mbom_revision_id,
          latestOnly: req.query.latest_only,
          page: req.query.page,
          pageSize: req.query.pageSize ?? req.query.page_size,
        })
      )
    )
  );
  router.post("/process-plans", ...plans("create"), wrap(async (req, res) => res.status(201).json(await Plans.createPlan(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/process-plans/:ref", ...plans("read"), wrap(async (req, res) => res.json(await Plans.getPlan(...A(req), req.params.ref))));
  router.patch("/process-plans/:ref", ...plans("update"), wrap(async (req, res) => res.json(await Plans.updatePlan(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.delete("/process-plans/:ref", ...plans("delete"), wrap(async (req, res) => res.json(await Plans.deletePlan(...A(req), req.params.ref, req.actor, req.ip))));
  router.post(
    "/process-plans/:ref/release",
    ...plans("update"),
    wrap(async (req, res) => res.json(await Plans.releasePlan(...A(req), req.params.ref, { requireCoverage: String(req.query.require_coverage) === "true" }, req.actor, req.ip)))
  );
  router.post("/process-plans/:ref/revise", ...plans("update"), wrap(async (req, res) => res.status(201).json(await Plans.revisePlan(...A(req), req.params.ref, req.actor, req.ip))));
  router.post("/process-plans/:ref/obsolete", ...plans("update"), wrap(async (req, res) => res.json(await Plans.obsoletePlan(...A(req), req.params.ref, req.actor, req.ip))));
  router.get("/process-plans/:ref/coverage", ...plans("read"), wrap(async (req, res) => res.json(await Plans.planCoverage(...A(req), req.params.ref))));

  router.get("/process-plans/:ref/operations", ...plans("read"), wrap(async (req, res) => res.json(await Operations.listOperations(...A(req), req.params.ref))));
  router.post("/process-plans/:ref/operations", ...plans("update"), wrap(async (req, res) => res.status(201).json(await Operations.addOperation(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.get("/process-plans/:ref/operations/:op", ...plans("read"), wrap(async (req, res) => res.json(await Operations.getOperation(...A(req), req.params.ref, req.params.op))));
  router.patch("/process-plans/:ref/operations/:op", ...plans("update"), wrap(async (req, res) => res.json(await Operations.updateOperation(...A(req), req.params.ref, req.params.op, req.body || {}, req.actor, req.ip))));
  router.delete("/process-plans/:ref/operations/:op", ...plans("update"), wrap(async (req, res) => res.json(await Operations.deleteOperation(...A(req), req.params.ref, req.params.op, req.actor, req.ip))));
  router.post("/process-plans/:ref/operations/:op/resources", ...plans("update"), wrap(async (req, res) => res.status(201).json(await Operations.addOperationResource(...A(req), req.params.ref, req.params.op, req.body || {}, req.actor, req.ip))));
  router.delete("/process-plans/:ref/operations/:op/resources/:id", ...plans("update"), wrap(async (req, res) => res.json(await Operations.removeOperationResource(...A(req), req.params.ref, req.params.op, req.params.id, req.actor, req.ip))));
  router.post("/process-plans/:ref/operations/:op/materials", ...plans("update"), wrap(async (req, res) => res.status(201).json(await Operations.addOperationMaterial(...A(req), req.params.ref, req.params.op, req.body || {}, req.actor, req.ip))));
  router.delete("/process-plans/:ref/operations/:op/materials/:id", ...plans("update"), wrap(async (req, res) => res.json(await Operations.removeOperationMaterial(...A(req), req.params.ref, req.params.op, req.params.id, req.actor, req.ip))));

  // ── Work orders ────────────────────────────────────────────────────────────
  router.get(
    "/work-orders",
    ...workOrders("read"),
    wrap(async (req, res) =>
      res.json(
        await WorkOrders.listWorkOrders(db, {
          tenantId: tenantOf(req),
          status: req.query.status,
          q: req.query.q,
          planId: req.query.plan_id,
          priority: req.query.priority,
          dueBefore: req.query.due_before,
          dueAfter: req.query.due_after,
          project: req.query.project,
          page: req.query.page,
          pageSize: req.query.pageSize ?? req.query.page_size,
        })
      )
    )
  );
  router.post("/work-orders", ...workOrders("create"), wrap(async (req, res) => res.status(201).json(await WorkOrders.createWorkOrder(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/work-orders/:ref", ...workOrders("read"), wrap(async (req, res) => res.json(await WorkOrders.getWorkOrder(...A(req), req.params.ref))));
  router.patch("/work-orders/:ref", ...workOrders("update"), wrap(async (req, res) => res.json(await WorkOrders.updateWorkOrder(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.delete("/work-orders/:ref", ...workOrders("delete"), wrap(async (req, res) => res.json(await WorkOrders.deleteWorkOrder(...A(req), req.params.ref, req.actor, req.ip))));
  router.post("/work-orders/:ref/release", ...workOrders("update"), wrap(async (req, res) => res.json(await WorkOrders.releaseWorkOrder(...A(req), req.params.ref, req.actor, req.ip, { schedule: req.body?.schedule !== false }))));
  router.post("/work-orders/:ref/cancel", ...workOrders("update"), wrap(async (req, res) => res.json(await WorkOrders.cancelWorkOrder(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));

  // ── Calendars, bookings, scheduling, dispatch ──────────────────────────────
  router.get("/factory/nodes/:ref/shifts", ...nodes("read"), wrap(async (req, res) => res.json(await Calendar.listShifts(...A(req), req.params.ref))));
  router.post("/factory/nodes/:ref/shifts", ...nodes("update"), wrap(async (req, res) => res.status(201).json(await Calendar.addShift(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.patch("/factory/nodes/:ref/shifts/:shift", ...nodes("update"), wrap(async (req, res) => res.json(await Calendar.updateShift(...A(req), req.params.ref, req.params.shift, req.body || {}, req.actor, req.ip))));
  router.delete("/factory/nodes/:ref/shifts/:shift", ...nodes("update"), wrap(async (req, res) => res.json(await Calendar.deleteShift(...A(req), req.params.ref, req.params.shift, req.actor, req.ip))));
  router.get("/factory/nodes/:ref/calendar-exceptions", ...nodes("read"), wrap(async (req, res) => res.json(await Calendar.listExceptions(...A(req), req.params.ref))));
  router.post("/factory/nodes/:ref/calendar-exceptions", ...nodes("update"), wrap(async (req, res) => res.status(201).json(await Calendar.addException(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.delete("/factory/nodes/:ref/calendar-exceptions/:date", ...nodes("update"), wrap(async (req, res) => res.json(await Calendar.removeException(...A(req), req.params.ref, req.params.date, req.actor, req.ip))));
  router.get("/factory/nodes/:ref/calendar", ...nodes("read"), wrap(async (req, res) => res.json(await Calendar.calendarView(...A(req), req.params.ref, { from: req.query.from, to: req.query.to }))));

  router.get("/resources/:ref/bookings", ...resources("read"), wrap(async (req, res) => res.json(await Bookings.listBookings(...A(req), req.params.ref, { from: req.query.from, to: req.query.to, kind: req.query.kind }))));
  router.post("/resources/:ref/bookings", ...resources("update"), wrap(async (req, res) => res.status(201).json(await Bookings.createBooking(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.delete("/resources/:ref/bookings/:id", ...resources("update"), wrap(async (req, res) => res.json(await Bookings.deleteBooking(...A(req), req.params.ref, req.params.id, req.actor, req.ip))));
  router.get("/resources/:ref/capacity", ...resources("read"), wrap(async (req, res) => res.json(await Bookings.resourceCapacity(...A(req), req.params.ref, { from: req.query.from, to: req.query.to }))));

  router.post("/work-orders/:ref/operations/:op/schedule", ...workOrders("update"), wrap(async (req, res) => res.json(await Scheduling.scheduleOperation(...A(req), req.params.ref, req.params.op, req.body || {}, req.actor, req.ip))));
  // assigning jobs to operators (supervisors): the board, assign (again = move), take off
  router.get("/assignments", ...workOrders("read"), wrap(async (req, res) => res.json(await Assignments.assignmentBoard(...A(req), { limit: req.query.limit }))));
  router.post("/work-orders/:ref/operations/:op/operator", ...workOrders("update"), wrap(async (req, res) => res.json(await Assignments.assignOperator(...A(req), req.params.ref, req.params.op, req.body || {}, req.actor, req.ip))));
  router.delete("/work-orders/:ref/operations/:op/operator", ...workOrders("update"), wrap(async (req, res) => res.json(await Assignments.unassignOperator(...A(req), req.params.ref, req.params.op, req.actor, req.ip))));
  router.delete("/work-orders/:ref/operations/:op/schedule", ...workOrders("update"), wrap(async (req, res) => res.json(await Scheduling.unscheduleOperation(...A(req), req.params.ref, req.params.op, req.actor, req.ip))));
  router.get("/work-orders/:ref/operations/:op/readiness", ...workOrders("read"), wrap(async (req, res) => res.json(await Scheduling.operationReadiness(...A(req), req.params.ref, req.params.op))));
  router.get("/schedule/queue", ...workOrders("read"), wrap(async (req, res) => res.json(await Scheduling.unscheduledQueue(...A(req), { limit: req.query.limit }))));
  router.get("/dispatch", ...workOrders("read"), wrap(async (req, res) => res.json(await Scheduling.dispatchList(...A(req), { from: req.query.from, to: req.query.to, nodeId: req.query.node_id, resourceId: req.query.resource_id }))));

  // ── Planning (automatic scheduling): profiles, settings, runs, an operation's material outlook and lock ──
  const planning = (action) => [authAsync, scoped(R.planning, undefined, action)];
  router.get("/planning/profiles", ...planning("read"), wrap(async (req, res) => res.json(await PlanProfiles.listProfiles(...A(req)))));
  router.post("/planning/profiles", ...planning("create"), wrap(async (req, res) => res.status(201).json(await PlanProfiles.createProfile(...A(req), req.body || {}, req.actor, req.ip))));
  router.put("/planning/profiles/:id", ...planning("update"), wrap(async (req, res) => res.json(await PlanProfiles.updateProfile(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.delete("/planning/profiles/:id", ...planning("delete"), wrap(async (req, res) => res.json(await PlanProfiles.deleteProfile(...A(req), req.params.id, req.actor, req.ip))));
  router.get("/planning/changeovers", ...planning("read"), wrap(async (req, res) => res.json(await listChangeovers(...A(req), { node_id: req.query.node_id }))));
  router.put("/planning/changeovers", ...planning("update"), wrap(async (req, res) => res.json(await saveChangeover(...A(req), req.body || {}, req.actor, req.ip))));
  router.delete("/planning/changeovers/:id", ...planning("update"), wrap(async (req, res) => res.json(await deleteChangeover(...A(req), req.params.id, req.actor, req.ip))));
  router.get("/planning/settings", ...planning("read"), wrap(async (req, res) => res.json(await getPlanningSettings(...A(req)))));
  router.put("/planning/settings", ...planning("update"), wrap(async (req, res) => res.json(await updatePlanningSettings(...A(req), req.body || {}, req.actor, req.ip))));
  router.post("/planning/runs", ...planning("create"), wrap(async (req, res) => res.status(201).json(await PlanRuns.createRun(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/planning/runs", ...planning("read"), wrap(async (req, res) => res.json(await PlanRuns.listRuns(...A(req), { status: req.query.status, limit: req.query.limit }))));
  router.get("/planning/runs/compare", ...planning("read"), wrap(async (req, res) => res.json(await PlanRuns.compareRuns(...A(req), String(req.query.ids || "").split(",")))));
  router.get("/planning/runs/:id", ...planning("read"), wrap(async (req, res) => res.json(await PlanRuns.getRun(...A(req), req.params.id))));
  router.post("/planning/runs/:id/apply", ...planning("execute"), wrap(async (req, res) => res.json(await PlanRuns.applyRun(...A(req), req.params.id, req.actor, req.ip))));
  router.post("/planning/runs/:id/discard", ...planning("update"), wrap(async (req, res) => res.json(await PlanRuns.discardRun(...A(req), req.params.id, req.actor, req.ip))));
  router.get("/planning/operations/:id/material", ...planning("read"), wrap(async (req, res) => res.json(await PlanOps.operationMaterial(...A(req), req.params.id))));
  router.patch("/planning/operations/:id/lock", ...planning("update"), wrap(async (req, res) => res.json(await PlanOps.setOperationLock(...A(req), req.params.id, req.body ? req.body.locked : undefined, req.actor, req.ip))));

  // ── Execution ──────────────────────────────────────────────────────────────
  router.get("/my-work", ...exec("read"), wrap(async (req, res) => res.json(await Execution.myWork(...A(req), req.actor))));
  router.post("/work-orders/:ref/operations/:op/executions", ...exec("create"), wrap(async (req, res) => res.status(201).json(await Execution.startExecution(...A(req), req.params.ref, req.params.op, req.body || {}, req.actor, req.ip))));
  router.get("/work-orders/:ref/operations/:op/executions", ...exec("read"), wrap(async (req, res) => res.json(await Execution.operationExecutions(...A(req), req.params.ref, req.params.op))));
  router.post("/executions/:id/end", ...exec("update"), wrap(async (req, res) => res.json(await Execution.endExecution(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.get(
    "/executions",
    ...exec("read"),
    wrap(async (req, res) =>
      res.json(
        await Execution.listExecutions(...A(req), {
          status: req.query.status,
          overdue: req.query.overdue,
          operatorUserId: req.query.operator,
          workOrder: req.query.work_order,
          operation: req.query.operation,
          from: req.query.from,
          to: req.query.to,
          page: req.query.page,
          pageSize: req.query.pageSize ?? req.query.page_size,
        })
      )
    )
  );
  router.get("/executions/:id", ...exec("read"), wrap(async (req, res) => res.json(await Execution.getExecution(...A(req), req.params.id))));
  router.get("/operators/utilization", ...exec("read"), wrap(async (req, res) => res.json(await Execution.operatorUtilization(...A(req), { from: req.query.from, to: req.query.to }))));

  // ── Tracking: how items are tracked, lots and serial numbers ───────────────
  const tracking = (action) => [authAsync, scoped(R.tracking, undefined, action)];
  const lots = (action) => [authAsync, scoped(R.identities, OBJECT_TYPES.lot, action)];
  const serials = (action) => [authAsync, scoped(R.identities, OBJECT_TYPES.serial, action)];
  const page = (req) => ({ page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size });
  router.get("/tracking", ...tracking("read"), wrap(async (req, res) => res.json(await Tracking.listTracking(...A(req), { mode: req.query.mode, q: req.query.q, configured: req.query.configured, ...page(req) }))));
  router.get("/items/:ref/tracking", ...tracking("read"), wrap(async (req, res) => res.json(await Tracking.getTracking(...A(req), req.params.ref))));
  router.put("/items/:ref/tracking", ...tracking("update"), wrap(async (req, res) => res.json(await Tracking.setTracking(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.get("/lots", ...lots("read"), wrap(async (req, res) => res.json(await Identities.listLots(...A(req), { item: req.query.item, status: req.query.status, source: req.query.source, q: req.query.q, expired: req.query.expired, expiringBefore: req.query.expiring_before, workOrder: req.query.work_order, ...page(req) }))));
  router.post("/lots", ...lots("create"), wrap(async (req, res) => res.status(201).json(await Identities.receiveLot(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/lots/:ref", ...lots("read"), wrap(async (req, res) => res.json(await Identities.getLot(...A(req), req.params.ref))));
  router.patch("/lots/:ref", ...lots("update"), wrap(async (req, res) => res.json(await Identities.updateLot(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.get("/serials", ...serials("read"), wrap(async (req, res) => res.json(await Identities.listSerials(...A(req), { item: req.query.item, status: req.query.status, q: req.query.q, workOrder: req.query.work_order, ...page(req) }))));
  router.get("/serials/:ref", ...serials("read"), wrap(async (req, res) => res.json(await Identities.getSerial(...A(req), req.params.ref))));
  router.get("/work-orders/:ref/identities", ...workOrders("read"), wrap(async (req, res) => res.json(await Identities.workOrderIdentities(...A(req), req.params.ref))));

  router.post("/executions/:id/consume", ...exec("update"), wrap(async (req, res) => res.status(201).json(await Genealogy.consume(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.get("/executions/:id/consumption", ...exec("read"), wrap(async (req, res) => res.json(await Genealogy.executionConsumption(...A(req), req.params.id))));
  router.get("/work-orders/:ref/consumption", ...workOrders("read"), wrap(async (req, res) => res.json(await Genealogy.workOrderConsumption(...A(req), req.params.ref))));
  router.get("/work-orders/:ref/as-built", ...workOrders("read"), wrap(async (req, res) => res.json(await Genealogy.asBuilt(...A(req), req.params.ref))));
  router.get("/trace/lots/:ref", ...lots("read"), wrap(async (req, res) => res.json(await Genealogy.trace(...A(req), "lot", req.params.ref, { item: req.query.item }))));
  router.get("/trace/serials/:ref", ...serials("read"), wrap(async (req, res) => res.json(await Genealogy.trace(...A(req), "serial", req.params.ref, { item: req.query.item }))));

  // ── Inventory: locations, the ledger, material requests, returns ────────────
  const stock = (action) => [authAsync, scoped(R.inventory, OBJECT_TYPES.stockLocation, action)];
  const requests = (action) => [authAsync, scoped(R.materialRequests, OBJECT_TYPES.materialRequest, action)];
  router.get("/stock/locations", ...stock("read"), wrap(async (req, res) => res.json(await Inventory.listLocations(...A(req), { status: req.query.status, q: req.query.q, ...page(req) }))));
  router.post("/stock/locations", ...stock("create"), wrap(async (req, res) => res.status(201).json(await Inventory.createLocation(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/stock/locations/:ref", ...stock("read"), wrap(async (req, res) => res.json(await Inventory.getLocation(...A(req), req.params.ref))));
  router.patch("/stock/locations/:ref", ...stock("update"), wrap(async (req, res) => res.json(await Inventory.updateLocation(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.get("/stock", ...stock("read"), wrap(async (req, res) => res.json(await Inventory.listStock(...A(req), { item: req.query.item, location: req.query.location, lot: req.query.lot, q: req.query.q, ...page(req) }))));
  router.get("/stock/movements", ...stock("read"), wrap(async (req, res) => res.json(await Inventory.listMovements(...A(req), { item: req.query.item, kind: req.query.kind, workOrder: req.query.work_order, request: req.query.request, location: req.query.location, ...page(req) }))));
  router.post("/stock/receipts", ...stock("update"), wrap(async (req, res) => res.status(201).json(await Inventory.receiveStock(...A(req), req.body || {}, req.actor, req.ip))));
  router.post("/stock/adjustments", ...stock("update"), wrap(async (req, res) => res.status(201).json(await Inventory.adjustStock(...A(req), req.body || {}, req.actor, req.ip))));
  router.post("/stock/returns", ...requests("create"), wrap(async (req, res) => res.status(201).json(await Inventory.returnMaterial(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/inventory", ...requests("read"), wrap(async (req, res) => res.json(await Inventory.inventoryView(...A(req), { workOrder: req.query.work_order, mbomRevisionId: req.query.mbom_revision_id }))));
  router.get("/material-requests", ...requests("read"), wrap(async (req, res) => res.json(await Inventory.listRequests(...A(req), { status: req.query.status, workOrder: req.query.work_order, q: req.query.q, ...page(req) }))));
  router.post("/material-requests", ...requests("create"), wrap(async (req, res) => res.status(201).json(await Inventory.createRequest(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/material-requests/:ref", ...requests("read"), wrap(async (req, res) => res.json(await Inventory.getRequest(...A(req), req.params.ref))));
  router.post("/material-requests/:ref/approve", ...requests("update"), wrap(async (req, res) => res.json(await Inventory.approveRequest(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/material-requests/:ref/reject", ...requests("update"), wrap(async (req, res) => res.json(await Inventory.rejectRequest(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/material-requests/:ref/cancel", ...requests("update"), wrap(async (req, res) => res.json(await Inventory.cancelRequest(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/material-requests/:ref/issue", ...requests("update"), wrap(async (req, res) => res.json(await Inventory.issueMaterial(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));

  // ── Identity at stock: renumber, split, labels, scan ────────────────────────
  router.post("/serials/:ref/renumber", ...serials("update"), wrap(async (req, res) => res.json(await StockIdentity.renumberSerial(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/lots/:ref/split", ...lots("update"), wrap(async (req, res) => res.status(201).json(await StockIdentity.splitLot(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.get("/lots/:ref/label", ...lots("read"), wrap(async (req, res) => res.json(await StockIdentity.labelFor(...A(req), "lot", req.params.ref))));
  router.get("/serials/:ref/label", ...serials("read"), wrap(async (req, res) => res.json(await StockIdentity.labelFor(...A(req), "serial", req.params.ref))));
  router.post("/scan", ...stock("read"), wrap(async (req, res) => res.json(await StockIdentity.scan(...A(req), req.body || {}, req.actor, req.ip))));

  router.get("/work-orders/:ref/configuration-check", ...workOrders("read"), wrap(async (req, res) => res.json(await Configuration.verifyConfiguration(...A(req), req.params.ref))));
  router.post("/work-orders/:ref/configuration-check/non-conformance", ...workOrders("update"), wrap(async (req, res) => res.status(201).json(await Configuration.raiseConfigurationNonConformance(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));

  router.get("/work-orders/:ref/documents", ...workOrders("read"), wrap(async (req, res) => res.json(await WoDocuments.listDocuments(...A(req), req.params.ref))));
  router.post("/work-orders/:ref/documents", ...workOrders("update"), wrap(async (req, res) => res.status(201).json(await WoDocuments.addDocument(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.delete("/work-orders/:ref/documents/:id", ...workOrders("update"), wrap(async (req, res) => res.json(await WoDocuments.removeDocument(...A(req), req.params.ref, req.params.id, req.actor, req.ip))));
  // Work instruction steps (FR-015): authored on the plan operation, completed by the operator.
  router.get("/process-plans/:ref/operations/:op/steps", ...plans("read"), wrap(async (req, res) => res.json(await Steps.listSteps(...A(req), req.params.ref, req.params.op))));
  router.post("/process-plans/:ref/operations/:op/steps", ...plans("update"), wrap(async (req, res) => res.status(201).json(await Steps.addStep(...A(req), req.params.ref, req.params.op, req.body || {}, req.actor, req.ip))));
  router.patch("/process-plans/:ref/operations/:op/steps/:id", ...plans("update"), wrap(async (req, res) => res.json(await Steps.updateStep(...A(req), req.params.ref, req.params.op, req.params.id, req.body || {}, req.actor, req.ip))));
  router.delete("/process-plans/:ref/operations/:op/steps/:id", ...plans("update"), wrap(async (req, res) => res.json(await Steps.deleteStep(...A(req), req.params.ref, req.params.op, req.params.id, req.actor, req.ip))));
  router.get("/executions/:id/steps", ...exec("read"), wrap(async (req, res) => res.json(await Steps.executionSteps(...A(req), req.params.id))));
  router.post("/executions/:id/steps/:step/complete", ...exec("update"), wrap(async (req, res) => res.json(await Steps.completeStep(...A(req), req.params.id, req.params.step, req.body || {}, req.actor, req.ip))));
  router.post("/executions/:id/steps/:step/not-done", ...exec("update"), wrap(async (req, res) => res.json(await Steps.markStepNotDone(...A(req), req.params.id, req.params.step, req.body || {}, req.actor, req.ip))));

  mountCoreProcurementRoutes(router, { db, authAsync, scoped, wrap });
  const post = (path, guard, fn, status = 200) => router.post(path, ...guard, wrap(async (req, res) => res.status(status).json(await fn(req))));

  // ── Dispatch lists (FR-026): finished goods leaving for a customer ───────────
  const dsp = (action) => [authAsync, scoped(R.dispatch, OBJECT_TYPES.dispatchList, action)];
  router.get("/dispatch-lists", ...dsp("read"), wrap(async (req, res) => res.json(await Dispatch.listLists(...A(req), { status: req.query.status, q: req.query.q, workOrder: req.query.work_order, serial: req.query.serial, ...page(req) }))));
  post("/dispatch-lists", dsp("create"), (req) => Dispatch.createList(...A(req), req.body || {}, req.actor, req.ip), 201);
  router.get("/dispatch-lists/:ref", ...dsp("read"), wrap(async (req, res) => res.json(await Dispatch.getList(...A(req), req.params.ref))));
  router.patch("/dispatch-lists/:ref", ...dsp("update"), wrap(async (req, res) => res.json(await Dispatch.updateList(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  post("/dispatch-lists/:ref/lines", dsp("update"), (req) => Dispatch.addLines(...A(req), req.params.ref, req.body || {}, req.actor, req.ip), 201);
  router.delete("/dispatch-lists/:ref/lines/:line", ...dsp("update"), wrap(async (req, res) => res.json(await Dispatch.removeLine(...A(req), req.params.ref, req.params.line, req.actor, req.ip))));
  // The floor-plan picture of a node: the ground of the plant world.
  router.get("/factory/nodes/:ref/floor-plan", ...nodes("read"), wrap(async (req, res) => { const f = await FloorPlan.getFloorPlan(...A(req), req.params.ref); res.set("Content-Type", f.mime).set("Cache-Control", "private, max-age=60").send(f.data); }));
  router.get("/factory/nodes/:ref/floor-plan/info", ...nodes("read"), wrap(async (req, res) => res.json(await FloorPlan.floorPlanInfo(...A(req), req.params.ref))));
  router.put("/factory/nodes/:ref/floor-plan", ...nodes("update"), wrap(async (req, res) => res.json(await FloorPlan.setFloorPlan(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.delete("/factory/nodes/:ref/floor-plan", ...nodes("update"), wrap(async (req, res) => res.json(await FloorPlan.clearFloorPlan(...A(req), req.params.ref, req.actor, req.ip))));
  // The plant world (D8): every machine's live state in one read, and where an order goes.
  // Anyone who may see the factory, its machines, the shop floor or the overview may see the plant world; the scene sends names and places only.
  const anyOf = (...guards) => async (req, res, next) => {
    let denied = null;
    for (const guard of guards) {
      const outcome = await new Promise((done) => guard(req, res, (e) => done(e || null)));
      if (!outcome) return next();
      denied = denied || outcome;
    }
    return next(denied);
  };
  const seeing = () => [authAsync, anyOf(scoped(R.factory, OBJECT_TYPES.node, "read"), scoped(R.resources, OBJECT_TYPES.resource, "read"), scoped(R.execution, OBJECT_TYPES.execution, "read"), scoped(R.overview, undefined, "read"))];
  router.get("/world/living", ...seeing(), wrap(async (req, res) => res.json(await Living.livingState(...A(req)))));
  router.get("/world/scene", ...seeing(), wrap(async (req, res) => res.json(await World.worldScene(...A(req)))));
  router.get("/world/state", ...seeing(), wrap(async (req, res) => res.json(await World.worldState(...A(req)))));
  router.get("/world/orders", ...seeing(), wrap(async (req, res) => res.json({ items: await World.flowChoices(...A(req)) })));
  router.get("/world/flow/:ref", ...seeing(), wrap(async (req, res) => res.json(await World.orderFlow(...A(req), req.params.ref))));

  // Factory layouts (D8, docs/FACTORY_LAYOUT.md). Reading a published layout and the parts library is open to whoever may see the plant; a draft and every
  // change need the layout role (iam.mes-core.layout); a customer's own parts are added by its MES administrator.
  const layoutRead = () => [authAsync, anyOf(scoped(R.layout, OBJECT_TYPES.layout, "read"), scoped(R.factory, OBJECT_TYPES.node, "read"), scoped(R.resources, OBJECT_TYPES.resource, "read"), scoped(R.execution, OBJECT_TYPES.execution, "read"), scoped(R.overview, undefined, "read"))];
  const layoutRole = (action) => [authAsync, scoped(R.layout, OBJECT_TYPES.layout, action)];
  const layoutAdmin = (action) => [authAsync, scoped(R.admin, undefined, action)];
  router.get("/layouts/sites", ...layoutRead(), wrap(async (req, res) => res.json(await Layouts.layoutSites(...A(req)))));
  router.get("/layouts/library", ...layoutRead(), wrap(async (req, res) => res.json(await LayoutLibrary.listLibrary(...A(req)))));
  router.get("/layouts/library/:key/model", ...layoutRead(), wrap(async (req, res) => res.set("Content-Type", "model/gltf-binary").set("Cache-Control", "private, max-age=300").send(await LayoutLibrary.libraryModel(...A(req), req.params.key))));
  router.post("/layouts/library", ...layoutAdmin("create"), express.raw({ type: ["model/gltf-binary", "application/octet-stream"], limit: LayoutLibrary.MAX_MODEL_BYTES + 1024 }), wrap(async (req, res) => res.status(201).json(await LayoutLibrary.addLibraryItem(...A(req), req.query || {}, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.actor, req.ip))));
  router.delete("/layouts/library/:key", ...layoutAdmin("delete"), wrap(async (req, res) => res.json(await LayoutLibrary.retireLibraryItem(...A(req), req.params.key, req.actor, req.ip))));
  router.get("/layouts/plan", ...layoutRead(), wrap(async (req, res) => res.json({ plan: await Layouts.publishedPlan(...A(req), /^\d+$/.test(String(req.query.site || "")) ? Number(req.query.site) : null) })));
  router.get("/layouts/site/:ref/published", ...layoutRead(), wrap(async (req, res) => res.json({ layout: await Layouts.publishedLayout(...A(req), req.params.ref) })));
  router.post("/layouts/site/:ref/draft", ...layoutRole("create"), wrap(async (req, res) => res.json(await Layouts.openDraft(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.get("/layouts/:id", ...layoutRead(), wrap(async (req, res) => res.json(await Layouts.getLayout(...A(req), req.params.id))));
  router.get("/layouts/:id/versions", ...layoutRead(), wrap(async (req, res) => res.json(await Layouts.layoutVersions(...A(req), req.params.id))));
  router.put("/layouts/:id", ...layoutRole("update"), wrap(async (req, res) => res.json(await Layouts.saveLayout(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.post("/layouts/:id/publish", ...layoutRole("update"), wrap(async (req, res) => res.json(await Layouts.publishLayout(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.delete("/layouts/:id", ...layoutRole("delete"), wrap(async (req, res) => res.json(await Layouts.discardDraft(...A(req), req.params.id, req.actor, req.ip))));
  router.get("/dispatch-forms", ...dsp("read"), wrap(async (req, res) => res.json({ items: await DispatchForms.dispatchForms(...A(req)) })));
  router.get("/dispatch-lists/:ref/form", ...dsp("read"), wrap(async (req, res) => res.json(await DispatchForms.renderDispatchForm(...A(req), req.params.ref, { customer: typeof req.query.customer === "string" ? req.query.customer : undefined }))));
  router.put("/dispatch-lists/:ref/form-values", ...dsp("update"), wrap(async (req, res) => res.json(await Dispatch.setFormValues(...A(req), req.params.ref, req.body?.values || {}, req.actor, req.ip))));
  post("/dispatch-lists/:ref/release", dsp("update"), (req) => Dispatch.releaseList(...A(req), req.params.ref, req.actor, req.ip));
  post("/dispatch-lists/:ref/reopen", dsp("update"), (req) => Dispatch.reopenList(...A(req), req.params.ref, req.actor, req.ip));
  // dispatch.require_form: the customer's dispatch form must be complete before the goods go out (off: a missing field is a warning on the screen)
  post("/dispatch-lists/:ref/dispatch", dsp("update"), async (req) => {
    const required = await resolveConfigAsync(db, "dispatch.require_form", { tenantId: Number(req.tenantId) }).then((c) => c.value === true || c.value === "1" || c.value === "true").catch(() => false);
    if (required) {
      const form = await DispatchForms.renderDispatchForm(...A(req), req.params.ref);
      if (form.missing.length) throw new HttpError(409, `Fill in the dispatch form first: ${form.missing.join(", ")}`, { missing: form.missing });
    }
    return Dispatch.dispatchList(...A(req), req.params.ref, req.body || {}, req.actor, req.ip);
  });
  post("/dispatch-lists/:ref/deliver", dsp("update"), (req) => Dispatch.deliverList(...A(req), req.params.ref, req.actor, req.ip));
  post("/dispatch-lists/:ref/cancel", dsp("update"), (req) => Dispatch.cancelList(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  router.get("/work-orders/:ref/finished-goods", ...workOrders("read"), wrap(async (req, res) => res.json(await Dispatch.workOrderGoods(...A(req), req.params.ref))));

  // ── Service and maintenance (FR-037) ─────────────────────────────────────────
  const service = (action) => [authAsync, scoped(R.service, OBJECT_TYPES.serviceRequest, action)];
  router.get("/service/requests", ...service("read"), wrap(async (req, res) => res.json(await Service.listRequests(...A(req), { status: req.query.status, serial: req.query.serial, machine: req.query.machine, kind: req.query.kind, q: req.query.q, assigned: req.query.assigned, ...page(req) }, req.actor))));
  router.post("/service/requests", ...service("create"), wrap(async (req, res) => res.status(201).json(await Service.createRequest(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/service/requests/:ref", ...service("read"), wrap(async (req, res) => res.json(await Service.getRequest(...A(req), req.params.ref))));
  router.post("/service/requests/:ref/plan", ...service("update"), wrap(async (req, res) => res.json(await Service.planRequest(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/service/requests/:ref/start", ...service("update"), wrap(async (req, res) => res.json(await Service.startService(...A(req), req.params.ref, req.actor, req.ip))));
  router.post("/service/requests/:ref/actions", ...service("update"), wrap(async (req, res) => res.status(201).json(await Service.recordAction(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/service/requests/:ref/complete", ...service("update"), wrap(async (req, res) => res.json(await Service.completeRequest(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/service/requests/:ref/cancel", ...service("update"), wrap(async (req, res) => res.json(await Service.cancelRequest(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.get("/service/report", ...service("read"), wrap(async (req, res) => res.json(await Service.serviceReport(...A(req), { from: req.query.from, to: req.query.to }))));
  router.get("/serials/:ref/as-maintained", ...serials("read"), wrap(async (req, res) => res.json(await Service.asMaintained(...A(req), req.params.ref, { item: req.query.item }))));

  // ── Quality: activity kinds, characteristics, measurements, inspection reports ─
  const kinds = (action) => [authAsync, scoped(R.plans, undefined, action)];
  const books = (action) => [authAsync, scoped(R.qualityBook, OBJECT_TYPES.qualityBook, action)];
  router.get("/activity-kinds", ...kinds("read"), wrap(async (req, res) => res.json(await Quality.listKinds(...A(req), { status: req.query.status }))));
  router.post("/activity-kinds", ...kinds("create"), wrap(async (req, res) => res.status(201).json(await Quality.createKind(...A(req), req.body || {}, req.actor, req.ip))));
  router.patch("/activity-kinds/:ref", ...kinds("update"), wrap(async (req, res) => res.json(await Quality.updateKind(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.get("/process-plans/:ref/operations/:op/characteristics", ...plans("read"), wrap(async (req, res) => res.json(await Quality.listCharacteristics(...A(req), req.params.ref, req.params.op))));
  router.post("/process-plans/:ref/operations/:op/characteristics", ...plans("update"), wrap(async (req, res) => res.status(201).json(await Quality.addCharacteristic(...A(req), req.params.ref, req.params.op, req.body || {}, req.actor, req.ip))));
  router.patch("/process-plans/:ref/operations/:op/characteristics/:id", ...plans("update"), wrap(async (req, res) => res.json(await Quality.updateCharacteristic(...A(req), req.params.ref, req.params.op, req.params.id, req.body || {}, req.actor, req.ip))));
  router.delete("/process-plans/:ref/operations/:op/characteristics/:id", ...plans("update"), wrap(async (req, res) => res.json(await Quality.deleteCharacteristic(...A(req), req.params.ref, req.params.op, req.params.id, req.actor, req.ip))));
  router.post("/executions/:id/measurements", ...exec("update"), wrap(async (req, res) => res.status(201).json(await Quality.recordMeasurement(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.get("/executions/:id/measurements", ...exec("read"), wrap(async (req, res) => res.json(await Quality.executionMeasurements(...A(req), req.params.id))));
  router.get("/work-orders/:ref/operations/:op/measurements", ...workOrders("read"), wrap(async (req, res) => res.json(await Quality.operationMeasurements(...A(req), req.params.ref, req.params.op))));
  router.post("/work-orders/:ref/operations/:op/quality-book", ...books("create"), wrap(async (req, res) => res.status(201).json(await Quality.createQualityBook(...A(req), req.params.ref, req.params.op, req.actor, req.ip))));
  router.get("/quality-books", ...books("read"), wrap(async (req, res) => res.json(await Quality.listQualityBooks(...A(req), { workOrder: req.query.work_order, ...page(req) }))));
  router.get("/quality-books/:ref", ...books("read"), wrap(async (req, res) => res.json(await Quality.getQualityBook(...A(req), req.params.ref))));

  // ── Sign-off, amendments, non-conformances ──────────────────────────────────
  router.post("/executions/:id/sign", ...exec("update"), wrap(async (req, res) => res.status(201).json(await Signoff.sign(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.get("/executions/:id/signatures", ...exec("read"), wrap(async (req, res) => res.json(await Signoff.signatures(...A(req), req.params.id))));
  router.post("/executions/:id/amendments", ...exec("update"), wrap(async (req, res) => res.status(201).json(await Signoff.amend(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.get("/executions/:id/amendments", ...exec("read"), wrap(async (req, res) => res.json(await Signoff.listAmendments(...A(req), req.params.id))));
  router.post("/executions/:id/non-conformance", ...exec("update"), wrap(async (req, res) => res.status(201).json(await Signoff.raiseNonConformance(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.get("/work-orders/:ref/non-conformances", ...workOrders("read"), wrap(async (req, res) => res.json(await Signoff.workOrderNonConformances(...A(req), req.params.ref))));

  // ── Pause and resume ─────────────────────────────────────────────────────────
  router.post("/executions/:id/pause", ...exec("update"), wrap(async (req, res) => res.status(201).json(await Pauses.pause(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  router.post("/executions/:id/resume", ...exec("update"), wrap(async (req, res) => res.json(await Pauses.resume(...A(req), req.params.id, req.actor, req.ip))));
  router.get("/executions/:id/pauses", ...exec("read"), wrap(async (req, res) => res.json(await Pauses.listPauses(...A(req), req.params.id))));

  // ── Manual entry and machine events ──────────────────────────────────────────
  const intake = (action) => [authAsync, scoped(R.intake, OBJECT_TYPES.resource, action)];
  router.post("/work-orders/:ref/operations/:op/executions/record", ...exec("create"), wrap(async (req, res) => res.status(201).json(await Execution.recordExecution(...A(req), req.params.ref, req.params.op, req.body || {}, req.actor, req.ip))));
  router.post("/intake/events", ...intake("create"), wrap(async (req, res) => res.json(await Intake.ingestEvents(...A(req), (req.body || {}).events, req.actor, req.ip))));
  router.get("/resources/:ref/machine-events", ...resources("read"), wrap(async (req, res) => res.json(await Intake.listMachineEvents(...A(req), req.params.ref, { kind: req.query.kind, from: req.query.from, to: req.query.to, executionId: req.query.execution_id, ...page(req) }))));
  router.get("/resources/:ref/availability", ...resources("read"), wrap(async (req, res) => res.json(await Intake.machineAvailability(...A(req), req.params.ref, { from: req.query.from, to: req.query.to }))));
  router.get("/resources/:ref/telemetry", ...resources("read"), wrap(async (req, res) => res.json(await Intake.machineTelemetry(...A(req), req.params.ref, { metric: req.query.metric, from: req.query.from, to: req.query.to, bucket: req.query.bucket }))));

  // ── Production board ─────────────────────────────────────────────────────────
  router.get("/analytics/production", ...exec("read"), wrap(async (req, res) => res.json(await Analytics.productionAnalytics(...A(req), req.query))));
  router.get("/wip", ...workOrders("read"), wrap(async (req, res) => res.json(await Wip.wipBoard(...A(req), { status: req.query.status, q: req.query.q, overdue: req.query.overdue, ...page(req) }))));

  // ── Offline capture: what a terminal did while it had no network ─────────────
  router.post("/terminal/batch", ...exec("create"), wrap(async (req, res) => res.json(await Terminal.applyBatch(...A(req), req.body || {}, req.actor, req.ip))));

  return router;
}
