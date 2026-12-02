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
import { createScopedGuard } from "../access-control/guard.js";
import { MES_CORE_RESOURCES as R, OBJECT_TYPES, SOURCE_MODULE } from "./constants.js";
import * as Factory from "./factory.js";
import * as Resources from "./resources.js";

export function createMesCoreRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);
  const tenantOf = (req) => req.tenantId ?? null;
  const nodes = (action) => [authAsync, scoped(R.factory, OBJECT_TYPES.node, action)];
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

  return router;
}
