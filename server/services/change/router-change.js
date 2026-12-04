// REST router for the Change Management domain. Built as a factory so it
// reuses the application's auth, authorization and error middleware.
// Mounted at /api/change and /api/v1/change (mirrors server/services/pdm/router-pdm.js).
//
// Every route is entirely one data-access layer (per the async migration
// rule): data routes and bootstrap (`/foundation/ensure`, `/seed`) use
// `authAsync`/`canAsync` + `*Async` service twins, while the pure-vocabulary
// `/meta` route stays on the sync `auth`/`can` path.
import { Process, Constants, Validation, Requests, Orders, Notices, AffectedItems, Relationships, Configuration, Foundation, Seed } from "./index.js";
import { createScopedGuard } from "../access-control/guard.js";

const R = Constants.CHANGE_RESOURCES;

export function createChangeRouter({ express, db, auth, can, authAsync, canAsync, wrap }) {
  const router = express.Router();
  const tenantOf = (req) => req.tenantId ?? null;

  const canOverview = (a) => can(R.overview, a);
  const canRequests = (a) => can(R.requests, a);
  const canOrders = (a) => can(R.orders, a);
  const canNotices = (a) => can(R.notices, a);
  const canAffectedItems = (a) => can(R.affectedItems, a);
  const canCcb = (a) => can(R.ccb, a);
  const canAdmin = (a) => can(R.admin, a);

  const canOverviewAsync = (a) => canAsync(R.overview, a);
  // Requests, orders, notices, affected items and the CCB decisions are protected records: the guard asks "any scope or
  // share?" and the services decide per record.
  const scoped = createScopedGuard(db);
  const canRequestsAsync = (a) => scoped(R.requests, "change_request", a);
  const canOrdersAsync = (a) => scoped(R.orders, "change_order", a);
  const canNoticesAsync = (a) => scoped(R.notices, "change_notice", a);
  const canAffectedItemsAsync = (a) => scoped(R.affectedItems, "change_order", a);
  const canCcbAsync = (a) => scoped(R.ccb, "change_order", a);
  const canAdminAsync = (a) => canAsync(R.admin, a);

  // ── Meta, health ────────────────────────────────────────────────────────
  router.get(
    "/meta",
    auth,
    canOverview("read"),
    wrap((_req, res) => res.json({ source_module: Constants.SOURCE_MODULE, vocabulary: Validation.vocabulary(), resources: R }))
  );
  router.get("/health", authAsync, canOverviewAsync("read"), wrap(async (req, res) => res.json(await Foundation.changeHealthAsync(db, tenantOf(req)))));

  // ── Configuration ───────────────────────────────────────────────────────
  router.get("/config", authAsync, canAdminAsync("read"), wrap(async (req, res) => res.json(await Configuration.listConfigAsync(db, tenantOf(req)))));
  router.put(
    "/config/:key",
    authAsync,
    canAdminAsync("update"),
    wrap(async (req, res) => res.json(await Configuration.setConfigAsync(db, tenantOf(req), req.params.key, req.body?.value, req.actor, req.ip)))
  );

  // ── Customer-defined workflows (docs/CHANGE_WORKFLOW_DESIGN.md) ─────────────────────────────────────
  const assertKind = (kind) => {
    if (!Process.RECORD_KINDS.includes(kind)) throw new Validation.HttpError(400, `Unknown record kind "${kind}"`, { kinds: Process.RECORD_KINDS });
    return kind;
  };
  router.get("/workflows/vocabulary", authAsync, canAdminAsync("read"), wrap((_req, res) => res.json({ record_kinds: Process.RECORD_KINDS, status_kinds: Process.STATUS_KINDS, guards: Process.GUARDS })));
  router.get("/workflows/:kind/in-use", authAsync, canOverviewAsync("read"), wrap(async (req, res) => res.json(await Process.workflowsInUseAsync(db, tenantOf(req), assertKind(req.params.kind)))));
  router.get(
    "/workflows/:kind",
    authAsync,
    canAdminAsync("read"),
    wrap(async (req, res) => {
      const kind = assertKind(req.params.kind);
      const tenant = tenantOf(req);
      res.json({
        published: await Process.publishedWorkflowAsync(db, tenant, kind),
        draft: await Process.draftWorkflowAsync(db, tenant, kind),
        versions: await Process.listWorkflowVersionsAsync(db, tenant, kind),
        template: Process.TEMPLATES[kind],
      });
    })
  );
  router.put("/workflows/:kind", authAsync, canAdminAsync("update"), wrap(async (req, res) => res.json(await Process.saveDraftAsync(db, tenantOf(req), assertKind(req.params.kind), req.body || {}, req.actor))));
  router.post("/workflows/:kind/publish", authAsync, canAdminAsync("update"), wrap(async (req, res) => res.json(await Process.publishDraftAsync(db, tenantOf(req), assertKind(req.params.kind)))));

  // Steps of a record's workflow. Reading needs access to the record; taking a step checks the permission that step names.
  router.get("/requests/:ref/steps", authAsync, canRequestsAsync("read"), wrap(async (req, res) => res.json(await Requests.requestStepsAsync(db, tenantOf(req), req.params.ref, req.actor))));
  router.post("/requests/:ref/steps/:code", authAsync, canRequestsAsync("read"), wrap(async (req, res) => res.json(await Requests.takeRequestStepAsync(db, tenantOf(req), req.params.ref, req.params.code, { reason: req.body?.reason, promote: req.body?.promote }, req.actor, req.ip))));
  router.get("/orders/:ref/steps", authAsync, canOrdersAsync("read"), wrap(async (req, res) => res.json(await Orders.orderStepsAsync(db, tenantOf(req), req.params.ref, req.actor))));
  router.post("/orders/:ref/steps/:code", authAsync, canOrdersAsync("read"), wrap(async (req, res) => res.json(await Orders.takeOrderStepAsync(db, tenantOf(req), req.params.ref, req.params.code, { reason: req.body?.reason }, req.actor, req.ip))));
  router.get("/notices/:ref/steps", authAsync, canNoticesAsync("read"), wrap(async (req, res) => res.json(await Notices.noticeStepsAsync(db, tenantOf(req), req.params.ref, req.actor))));
  router.post("/notices/:ref/steps/:code", authAsync, canNoticesAsync("read"), wrap(async (req, res) => res.json(await Notices.takeNoticeStepAsync(db, tenantOf(req), req.params.ref, req.params.code, { reason: req.body?.reason }, req.actor, req.ip))));

  // Steps that wait for a second person.
  router.get("/approvals", authAsync, wrap(async (req, res) => res.json({ items: await Process.listApprovalsAsync(db, tenantOf(req), req.actor) })));
  router.post("/approvals/:id/decide", authAsync, wrap(async (req, res) => res.json(await Process.decideApprovalAsync(db, tenantOf(req), req.params.id, req.body?.decision, req.body?.reason, req.actor, req.ip))));

  // ── Bootstrap ───────────────────────────────────────────────────────────
  router.post("/foundation/ensure", authAsync, canAdminAsync("execute"), wrap(async (_req, res) => res.json(await Foundation.ensureChangeFoundationAsync(db))));
  router.post("/seed", authAsync, canAdminAsync("execute"), wrap(async (req, res) => res.json(await Seed.seedChangeAsync(db, tenantOf(req)))));

  // ── Change Requests (ECR) ───────────────────────────────────────────────
  router.get("/requests", authAsync, canRequestsAsync("read"), wrap(async (req, res) => { const out = await Requests.listRequestsAsync(db, { tenantId: tenantOf(req), ...req.query }); await Process.annotateAsync(db, tenantOf(req), "request", out.items); res.json(out); }));
  router.post("/requests", authAsync, canRequestsAsync("create"), wrap(async (req, res) => res.status(201).json(await Requests.createRequestAsync(db, tenantOf(req), req.body, req.actor, req.ip))));
  router.get("/requests/:ref", authAsync, canRequestsAsync("read"), wrap(async (req, res) => res.json((await Process.annotateAsync(db, tenantOf(req), "request", [await Requests.getRequestAsync(db, tenantOf(req), req.params.ref)]))[0])));
  router.put("/requests/:ref", authAsync, canRequestsAsync("update"), wrap(async (req, res) => res.json(await Requests.updateRequestAsync(db, tenantOf(req), req.params.ref, req.body, req.actor, req.ip))));
  router.post("/requests/:ref/submit", authAsync, canRequestsAsync("update"), wrap(async (req, res) => res.json(await Requests.submitRequestAsync(db, tenantOf(req), req.params.ref, req.actor, req.ip))));
  router.post("/requests/:ref/withdraw", authAsync, canRequestsAsync("update"), wrap(async (req, res) => res.json(await Requests.withdrawRequestAsync(db, tenantOf(req), req.params.ref, req.actor, req.ip))));
  router.post(
    "/requests/:ref/screen",
    authAsync,
    canCcbAsync("execute"),
    wrap(async (req, res) => res.json(await Requests.screenRequestAsync(db, tenantOf(req), req.params.ref, req.body?.decision, req.body?.reason ?? req.body?.comment ?? req.body?.notes, req.actor, req.ip)))
  );
  router.post(
    "/requests/:ref/fast-track",
    authAsync,
    canCcbAsync("execute"),
    wrap(async (req, res) => res.json(await Requests.fastTrackRequestAsync(db, tenantOf(req), req.params.ref, req.body?.reason ?? req.body?.comment ?? req.body?.notes, req.actor, req.ip)))
  );
  router.post(
    "/requests/:ref/promote",
    authAsync,
    canCcbAsync("execute"),
    wrap(async (req, res) => res.status(201).json(await Requests.promoteRequestAsync(db, tenantOf(req), req.params.ref, req.body, req.actor, req.ip)))
  );
  router.get("/requests/:ref/history", authAsync, canRequestsAsync("read"), wrap(async (req, res) => res.json(await Requests.listRequestHistoryAsync(db, tenantOf(req), req.params.ref))));

  // ── Change Orders (ECO) ─────────────────────────────────────────────────
  router.get("/orders", authAsync, canOrdersAsync("read"), wrap(async (req, res) => { const out = await Orders.listOrdersAsync(db, { tenantId: tenantOf(req), ...req.query }); await Process.annotateAsync(db, tenantOf(req), "order", out.items); res.json(out); }));
  router.post("/orders", authAsync, canOrdersAsync("create"), wrap(async (req, res) => res.status(201).json(await Orders.createOrderAsync(db, tenantOf(req), req.body, req.actor, req.ip))));
  router.get("/orders/:ref", authAsync, canOrdersAsync("read"), wrap(async (req, res) => res.json((await Process.annotateAsync(db, tenantOf(req), "order", [await Orders.getOrderAsync(db, tenantOf(req), req.params.ref)]))[0])));
  router.put("/orders/:ref", authAsync, canOrdersAsync("update"), wrap(async (req, res) => res.json(await Orders.updateOrderAsync(db, tenantOf(req), req.params.ref, req.body, req.actor, req.ip))));
  router.post("/orders/:ref/submit", authAsync, canOrdersAsync("update"), wrap(async (req, res) => res.json(await Orders.submitOrderAsync(db, tenantOf(req), req.params.ref, req.actor, req.ip))));
  // Fully async: `decideOrderAsync` fires the async Workflow binding trigger.
  router.post(
    "/orders/:ref/decide",
    authAsync,
    canCcbAsync("execute"),
    wrap(async (req, res) => res.json(await Orders.decideOrderAsync(db, tenantOf(req), req.params.ref, req.body?.decision, req.actor, req.ip, req.body?.reason ?? req.body?.comment ?? req.body?.notes)))
  );
  router.post("/orders/:ref/release", authAsync, canOrdersAsync("execute"), wrap(async (req, res) => res.json(await Orders.releaseOrderAsync(db, tenantOf(req), req.params.ref, req.actor, req.ip))));
  router.post("/orders/:ref/cancel", authAsync, canOrdersAsync("update"), wrap(async (req, res) => res.json(await Orders.cancelOrderAsync(db, tenantOf(req), req.params.ref, req.actor, req.ip))));
  router.get("/orders/:ref/history", authAsync, canOrdersAsync("read"), wrap(async (req, res) => res.json(await Orders.listOrderHistoryAsync(db, tenantOf(req), req.params.ref))));

  // ── Affected items & impact analysis ────────────────────────────────────
  router.get("/orders/:ref/affected-items", authAsync, canAffectedItemsAsync("read"), wrap(async (req, res) => res.json(await AffectedItems.listAffectedItemsAsync(db, tenantOf(req), req.params.ref))));
  router.post(
    "/orders/:ref/affected-items",
    authAsync,
    canAffectedItemsAsync("create"),
    wrap(async (req, res) => res.status(201).json(await AffectedItems.addAffectedItemAsync(db, tenantOf(req), req.params.ref, req.body, req.actor, req.ip)))
  );
  router.delete(
    "/orders/:ref/affected-items/:itemRef",
    authAsync,
    canAffectedItemsAsync("delete"),
    wrap(async (req, res) => res.json(await AffectedItems.removeAffectedItemAsync(db, tenantOf(req), req.params.ref, req.params.itemRef, req.actor, req.ip)))
  );
  router.get(
    "/impact",
    authAsync,
    canAffectedItemsAsync("read"),
    wrap(async (req, res) => res.json(await AffectedItems.listImpactAsync(db, tenantOf(req), { objectType: req.query.objectType || req.query.object_type, objectId: req.query.objectId || req.query.object_id, maxDepth: req.query.maxDepth })))
  );

  // ── Change Notices (ECN) ────────────────────────────────────────────────
  router.get("/notices", authAsync, canNoticesAsync("read"), wrap(async (req, res) => { const out = await Notices.listNoticesAsync(db, { tenantId: tenantOf(req), ...req.query }); await Process.annotateAsync(db, tenantOf(req), "notice", out.items); res.json(out); }));
  router.post("/notices", authAsync, canNoticesAsync("create"), wrap(async (req, res) => res.status(201).json(await Notices.createNoticeAsync(db, tenantOf(req), req.body, req.actor, req.ip))));
  router.get("/notices/:ref", authAsync, canNoticesAsync("read"), wrap(async (req, res) => res.json((await Process.annotateAsync(db, tenantOf(req), "notice", [await Notices.getNoticeAsync(db, tenantOf(req), req.params.ref)]))[0])));
  router.post("/notices/:ref/issue", authAsync, canNoticesAsync("update"), wrap(async (req, res) => res.json(await Notices.issueNoticeAsync(db, tenantOf(req), req.params.ref, req.actor, req.ip))));
  router.post("/notices/:ref/acknowledge", authAsync, canNoticesAsync("update"), wrap(async (req, res) => res.json(await Notices.acknowledgeNoticeAsync(db, tenantOf(req), req.params.ref, req.actor, req.ip))));
  router.get("/notices/:ref/history", authAsync, canNoticesAsync("read"), wrap(async (req, res) => res.json(await Notices.listNoticeHistoryAsync(db, tenantOf(req), req.params.ref))));

  // ── Relationships ────────────────────────────────────────────────────────
  router.get("/relationships", authAsync, canOverviewAsync("read"), wrap(async (req, res) => res.json(await Relationships.listRelationshipsAsync(db, { tenantId: tenantOf(req), ...req.query }))));
  router.post("/relationships", authAsync, canAdminAsync("create"), wrap(async (req, res) => res.status(201).json(await Relationships.createRelationshipAsync(db, tenantOf(req), req.body, req.actor, req.ip))));
  router.get("/relationships/:ref", authAsync, canOverviewAsync("read"), wrap(async (req, res) => res.json(await Relationships.getRelationshipAsync(db, tenantOf(req), req.params.ref))));
  router.delete("/relationships/:ref", authAsync, canAdminAsync("delete"), wrap(async (req, res) => res.json(await Relationships.deleteRelationshipAsync(db, tenantOf(req), req.params.ref))));

  return router;
}
