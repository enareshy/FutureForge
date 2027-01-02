// Advanced Planning API. Mounted by app.js behind the standard chain: authentication, usage metering, the customer's module licence and the installation entitlement.
// Each route is gated by its own permission resource; the services make the precise per-record decision (department rules on demand).
import { badPallet, newEnquiry, panelStatus, startReset } from "../sample/panel.ts";
import { createScopedGuard } from "../access-control/guard.js";
import { ADVANCED_PLANNING_RESOURCES as R, SOURCE_MODULE } from "./constants.js";
import { capacityView } from "./capacity.js";
import { runCoverage } from "./coverage-data.js";
import { cancelDemand, createDemand, getDemand, listDemand, updateDemand } from "./demand.js";
import { importDemand } from "./import.js";
import { deleteForecastLine, importForecast, listForecast, listForecastVersions, saveForecastLine } from "./forecast.js";
import { listCoproducts, saveCoproducts } from "./coproducts.js";
import { getParams, listParams, saveParams } from "./params.js";
import { checkCoverageScope, compareRuns, createRun, discardRun, getRun, listRuns } from "./runs.js";
import { cancelPlannedOrder, createPlanRun, getPlannedOrder, listPlannedOrders, mergePlannedOrders, peggingForDemand, peggingForOrder, splitPlannedOrder, updatePlannedOrder } from "./planned-orders.js";
import { releasePlannedOrder } from "./release.js";
import { checkSchedule } from "./schedule-check.js";
import { getSettings, updateSettings } from "./settings.js";
import { commitPreview, comparePreviews, createPreview, discardPreview, getPreview, listInputs, listPreviews, saveItemInputs, saveShiftsRunning } from "./previews.ts";
import { controlTower, lateOrderDetail } from "../controltower/tower.ts";
import { changeImpact, engineeringOverview, engineeringSource } from "../controltower/engineering.ts";
import { importEngineeringExport } from "../controltower/import.ts";
import { PDM_RESOURCES } from "../pdm/constants.js";
import { cancelRun as cancelSimulation, getRun as getSimulation, listRuns as listSimulations, makePlanPreview as simulationToPreview, runLog as simulationLog, scenarioOptions, simulatorStatus, startRun as startSimulation } from "../simulation/runs.ts";
import { dismissAlert, listAlerts, listTestEvents, machineDown, machineUp, palletArrives, supplierConfirmsLate } from "./alerts.ts";
import { HttpError } from "../../validation.js";
import { effectiveAccessAsync } from "../access.js";

export function createAdvancedPlanningRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);
  const gate = (resource, action) => [authAsync, scoped(resource, undefined, action)];
  const tenantOf = (req) => Number(req.tenantId);
  // The sample company's test events and panel are for its administrators (customer or platform administrator), not for everyone whose role covers all of
  // planning: a planner is never offered buttons that would then be refused.
  const sampleAdmin = (req, res, next) => {
    effectiveAccessAsync(db, req.actor.id).then((access) => {
      if ((access?.roles || []).some((r) => r.code === "iam.admin" || r.code === "platform.admin")) return next();
      next(new HttpError(403, "Test events and the sample panel are for the sample company's administrators"));
    }, next);
  };
  const A = (req) => [db, tenantOf(req)];

  router.get("/health", authAsync, scoped(R.overview, undefined, "read"), wrap(async (_req, res) => res.json({ status: "ok", source_module: SOURCE_MODULE })));

  // Demand
  router.get("/demand", ...gate(R.demand, "read"), wrap(async (req, res) => res.json(await listDemand(...A(req), { status: req.query.status, item: req.query.item, customer: req.query.customer, from: req.query.from, to: req.query.to, q: req.query.q, project: req.query.project, page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size }))));
  router.post("/demand", ...gate(R.demand, "create"), wrap(async (req, res) => res.status(201).json(await createDemand(...A(req), req.body || {}, req.actor, req.ip))));
  // The import is the one call the customer's ERP makes; `source` says which it was ("IMPORT" for a file chosen on screen, the default, or "API").
  router.post("/demand/import", ...gate(R.demand, "create"), wrap(async (req, res) => {
    const b = req.body || {};
    const source = b.source === undefined ? "IMPORT" : String(b.source).toUpperCase();
    if (!["IMPORT", "API"].includes(source)) throw new HttpError(422, "source must be IMPORT or API");
    res.json(await importDemand(...A(req), { format: b.format, text: b.text, rows: b.rows, mapping: b.mapping, dryRun: b.dry_run === true || b.dryRun === true }, req.actor, req.ip, { source }));
  }));
  router.get("/demand/:ref", ...gate(R.demand, "read"), wrap(async (req, res) => res.json(await getDemand(...A(req), req.params.ref))));
  router.patch("/demand/:ref", ...gate(R.demand, "update"), wrap(async (req, res) => res.json(await updateDemand(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/demand/:ref/cancel", ...gate(R.demand, "update"), wrap(async (req, res) => res.json(await cancelDemand(...A(req), req.params.ref, req.actor, req.ip))));

  // Item planning parameters
  router.get("/item-params", ...gate(R.parameters, "read"), wrap(async (req, res) => res.json(await listParams(...A(req), { q: req.query.q, supply: req.query.supply, missing: req.query.missing, page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size }))));
  router.get("/item-params/:item", ...gate(R.parameters, "read"), wrap(async (req, res) => res.json(await getParams(...A(req), req.params.item))));
  router.put("/item-params/:item", ...gate(R.parameters, "update"), wrap(async (req, res) => res.json(await saveParams(...A(req), req.params.item, req.body || {}, req.actor, req.ip))));
  router.get("/item-params/:item/coproducts", ...gate(R.parameters, "read"), wrap(async (req, res) => res.json(await listCoproducts(...A(req), req.params.item))));
  router.put("/item-params/:item/coproducts", ...gate(R.parameters, "update"), wrap(async (req, res) => res.json(await saveCoproducts(...A(req), req.params.item, req.body || {}, req.actor, req.ip))));

  // The workbench: coverage and capacity are computed from the records as they are now.
  router.get("/coverage", ...gate(R.overview, "read"), wrap(async (req, res) => { const { stock_used: _internal, ...result } = await runCoverage(...A(req), checkCoverageScope({ item: req.query.item, customer: req.query.customer, from: req.query.from, to: req.query.to })); res.json(result); }));
  router.get("/capacity", ...gate(R.overview, "read"), wrap(async (req, res) => res.json(await capacityView(...A(req), { from: req.query.from, to: req.query.to, bucket: req.query.bucket, nodeId: req.query.node_id ? Number(req.query.node_id) : undefined }))));

  // Settings
  router.get("/settings", ...gate(R.settings, "read"), wrap(async (req, res) => res.json(await getSettings(...A(req)))));
  router.put("/settings", ...gate(R.settings, "update"), wrap(async (req, res) => res.json(await updateSettings(...A(req), req.body || {}, req.actor, req.ip))));

  // Saved runs
  router.post("/runs", ...gate(R.runs, "create"), wrap(async (req, res) => res.status(201).json(await createRun(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/runs", ...gate(R.runs, "read"), wrap(async (req, res) => res.json(await listRuns(...A(req), { status: req.query.status, limit: req.query.limit, kind: req.query.kind }))));
  router.get("/runs/compare", ...gate(R.runs, "read"), wrap(async (req, res) => res.json(await compareRuns(...A(req), String(req.query.ids || "").split(",")))));
  router.get("/runs/:id", ...gate(R.runs, "read"), wrap(async (req, res) => res.json(await getRun(...A(req), req.params.id))));
  router.post("/runs/:id/discard", ...gate(R.runs, "update"), wrap(async (req, res) => res.json(await discardRun(...A(req), req.params.id, req.actor, req.ip))));

  // Forecast (stage 3)
  router.get("/forecast/versions", ...gate(R.demand, "read"), wrap(async (req, res) => res.json(await listForecastVersions(...A(req)))));
  router.post("/forecast/import", ...gate(R.demand, "create"), wrap(async (req, res) => res.json(await importForecast(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/forecast", ...gate(R.demand, "read"), wrap(async (req, res) => res.json(await listForecast(...A(req), { version: req.query.version, item: req.query.item, from: req.query.from, to: req.query.to, page: req.query.page, pageSize: req.query.pageSize }))));
  router.put("/forecast", ...gate(R.demand, "create"), wrap(async (req, res) => res.json(await saveForecastLine(...A(req), req.body || {}, req.actor, req.ip))));
  router.delete("/forecast/:id", ...gate(R.demand, "delete"), wrap(async (req, res) => res.json(await deleteForecastLine(...A(req), req.params.id, req.actor, req.ip))));

  // Planning runs and planned orders (stage 2)
  router.post("/plan-runs", ...gate(R.runs, "create"), wrap(async (req, res) => res.status(201).json(await createPlanRun(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/planned-orders", ...gate(R.runs, "read"), wrap(async (req, res) => res.json(await listPlannedOrders(...A(req), { status: req.query.status, kind: req.query.kind, item: req.query.item, run: req.query.run, q: req.query.q, page: req.query.page, pageSize: req.query.pageSize }))));
  router.get("/demand/:ref/pegging", ...gate(R.runs, "read"), wrap(async (req, res) => res.json(await peggingForDemand(...A(req), req.params.ref))));
  router.get("/planned-orders/:ref/pegging", ...gate(R.runs, "read"), wrap(async (req, res) => res.json(await peggingForOrder(...A(req), req.params.ref))));
  router.post("/planned-orders/merge", ...gate(R.runs, "update"), wrap(async (req, res) => res.json(await mergePlannedOrders(...A(req), (req.body || {}).refs, req.actor, req.ip))));
  router.get("/planned-orders/:ref", ...gate(R.runs, "read"), wrap(async (req, res) => res.json(await getPlannedOrder(...A(req), req.params.ref))));
  router.patch("/planned-orders/:ref", ...gate(R.runs, "update"), wrap(async (req, res) => res.json(await updatePlannedOrder(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/planned-orders/:ref/cancel", ...gate(R.runs, "update"), wrap(async (req, res) => res.json(await cancelPlannedOrder(...A(req), req.params.ref, req.actor, req.ip))));
  router.post("/planned-orders/:ref/split", ...gate(R.runs, "update"), wrap(async (req, res) => res.json(await splitPlannedOrder(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/planned-orders/:ref/schedule-check", ...gate(R.runs, "read"), wrap(async (req, res) => res.json(await checkSchedule(...A(req), req.params.ref))));
  router.post("/planned-orders/:ref/release", ...gate(R.release, "execute"), wrap(async (req, res) => res.json(await releasePlannedOrder(...A(req), req.params.ref, req.actor, req.ip))));

  // Plan previews and commit (D4): anyone with the previews right sees them; committing is for the plan owner (checked again inside).
  router.get("/plan-previews", ...gate(R.previews, "read"), wrap(async (req, res) => res.json(await listPreviews(...A(req), { status: req.query.status }))));
  router.post("/plan-previews", ...gate(R.previews, "create"), wrap(async (req, res) => res.status(201).json(await createPreview(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/plan-previews/compare", ...gate(R.previews, "read"), wrap(async (req, res) => res.json(await comparePreviews(...A(req), String(req.query.ids || "").split(",")))));
  router.get("/plan-previews/:id", ...gate(R.previews, "read"), wrap(async (req, res) => res.json(await getPreview(...A(req), req.params.id))));
  router.post("/plan-previews/:id/discard", ...gate(R.previews, "update"), wrap(async (req, res) => res.json(await discardPreview(...A(req), req.params.id, req.actor, req.ip))));
  router.post("/plan-previews/:id/commit", ...gate(R.commit, "execute"), wrap(async (req, res) => res.json(await commitPreview(...A(req), req.params.id, req.body || {}, req.actor, req.ip))));
  // The inputs: plain fields; saving one plans again in the background (the answer carries the new preview, still building).
  router.get("/plan-inputs", ...gate(R.previews, "read"), wrap(async (req, res) => res.json(await listInputs(...A(req), { q: req.query.q, page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size }))));
  router.put("/plan-inputs/items/:item", ...gate(R.parameters, "update"), wrap(async (req, res) => res.json(await saveItemInputs(...A(req), req.params.item, req.body || {}, req.actor, req.ip))));
  // Control tower and engineering view (D11): one page for management, read from the departments' own data; the engineering view shows where parts and changes come from.
  router.get("/control-tower", ...gate(R.overview, "read"), wrap(async (req, res) => res.json(await controlTower(...A(req), req.actor))));
  router.get("/control-tower/late/:key", ...gate(R.overview, "read"), wrap(async (req, res) => { const o = await lateOrderDetail(...A(req), String(req.params.key)); if (!o) throw new HttpError(404, "That order is no longer late"); res.json(o); }));
  router.get("/control-tower/engineering", ...gate(PDM_RESOURCES.overview, "read"), ...gate(R.overview, "read"), wrap(async (req, res) => res.json(await engineeringOverview(...A(req), { q: String(req.query.q ?? ""), limit: Number(req.query.limit ?? 200) }))));
  router.get("/control-tower/engineering/source", ...gate(PDM_RESOURCES.overview, "read"), ...gate(R.overview, "read"), wrap(async (req, res) => res.json(await engineeringSource(...A(req)))));
  router.get("/control-tower/engineering/changes/:ref/impact", ...gate(PDM_RESOURCES.overview, "read"), ...gate(R.overview, "read"), wrap(async (req, res) => res.json(await changeImpact(...A(req), req.params.ref))));
  router.post("/control-tower/engineering/import", ...gate(R.admin, "update"), wrap(async (req, res) => res.json(await importEngineeringExport(...A(req), req.body || {}, req.actor, req.ip))));

  // Factory simulation (D10): a scenario runs on a copy in the simulator service; nothing live is changed. Same permissions as the plan previews it can become.
  router.get("/simulation/status", ...gate(R.previews, "read"), wrap(async (_req, res) => res.json(await simulatorStatus())));
  router.get("/simulation/options", ...gate(R.previews, "read"), wrap(async (req, res) => res.json(await scenarioOptions(...A(req)))));
  router.get("/simulation/runs", ...gate(R.previews, "read"), wrap(async (req, res) => res.json(await listSimulations(...A(req)))));
  router.post("/simulation/runs", ...gate(R.previews, "create"), wrap(async (req, res) => res.status(202).json(await startSimulation(...A(req), req.body || {}, req.actor, req.ip))));
  router.get("/simulation/runs/:id", ...gate(R.previews, "read"), wrap(async (req, res) => res.json(await getSimulation(...A(req), req.params.id))));
  router.get("/simulation/runs/:id/log", ...gate(R.previews, "read"), wrap(async (req, res) => res.json(await simulationLog(...A(req), req.params.id))));
  router.post("/simulation/runs/:id/cancel", ...gate(R.previews, "create"), wrap(async (req, res) => res.json(await cancelSimulation(...A(req), req.params.id))));
  router.post("/simulation/runs/:id/plan-preview", ...gate(R.previews, "update"), wrap(async (req, res) => res.status(201).json(await simulationToPreview(...A(req), req.params.id, req.actor, req.ip))));
  router.put("/plan-inputs/work-centres/:node", ...gate(R.previews, "update"), wrap(async (req, res) => res.json(await saveShiftsRunning(...A(req), req.params.node, req.body || {}, req.actor, req.ip))));

  // Alerts of the plan watcher (D5) and the sample company's test event
  router.get("/alerts", ...gate(R.previews, "read"), wrap(async (req, res) => res.json(await listAlerts(...A(req), Number(req.actor?.id ?? req.user?.id), { status: req.query.status }))));
  router.post("/alerts/:id/dismiss", ...gate(R.previews, "update"), wrap(async (req, res) => res.json(await dismissAlert(...A(req), req.params.id, req.actor, req.ip))));
  router.get("/test-events", ...gate(R.admin, "update"), sampleAdmin, wrap(async (req, res) => res.json(await listTestEvents(...A(req)))));
  router.post("/test-events/pallet-arrives", ...gate(R.admin, "update"), sampleAdmin, wrap(async (req, res) => res.json(await palletArrives(...A(req), req.body || {}, req.actor, req.ip))));
  router.post("/test-events/machine-down", ...gate(R.admin, "update"), sampleAdmin, wrap(async (req, res) => res.json(await machineDown(...A(req), req.body || {}, req.actor, req.ip))));
  router.post("/test-events/machine-up", ...gate(R.admin, "update"), sampleAdmin, wrap(async (req, res) => res.json(await machineUp(...A(req), req.body || {}, req.actor, req.ip))));
  router.post("/test-events/new-enquiry", ...gate(R.admin, "update"), sampleAdmin, wrap(async (req, res) => res.json(await newEnquiry(...A(req), req.body || {}, req.actor, req.ip))));
  router.post("/test-events/bad-pallet", ...gate(R.admin, "update"), sampleAdmin, wrap(async (req, res) => res.json(await badPallet(...A(req), req.body || {}, req.actor, req.ip))));
  // The sample-company control panel (D12): status against the seed, and reset to the start. Sample customer and its administrator only.
  router.get("/sample-panel", ...gate(R.admin, "update"), sampleAdmin, wrap(async (req, res) => res.json(await panelStatus(...A(req)))));
  router.post("/sample-panel/reset", ...gate(R.admin, "update"), sampleAdmin, wrap(async (req, res) => res.status(202).json(await startReset(...A(req), req.actor, req.ip, req.socket?.localPort ?? null))));
  router.post("/test-events/supplier-late", ...gate(R.admin, "update"), sampleAdmin, wrap(async (req, res) => res.json(await supplierConfirmsLate(...A(req), req.body || {}, req.actor, req.ip))));

  return router;
}
