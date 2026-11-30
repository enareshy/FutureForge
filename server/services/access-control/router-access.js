// REST router for access management. Mounted at /api/access and /api/v1/access.
//
//   GET    /scope                              the caller's own effective read scope per record type
//   GET    /object-types                       record types that can be shared
//   GET    /user-grants?userId=                direct per-user grants
//   POST   /user-grants                        grant or deny a permission to one user (optionally scoped and time-limited)
//   DELETE /user-grants/:id
//   GET    /shares?objectType=&objectId=       who a record is shared with
//   POST   /shares                             share a record with a user, group, role or organization
//   DELETE /shares/:id
//   GET    /explain?userId=&resource=&action=[&objectType=&objectId=]   why a user can or cannot do something
//
// Every route is tenant-scoped and guarded by the iam.access.* permission resources (the customer's administrators).
import { createScopedGuard } from "./guard.js";
import { effectiveReadScope } from "./engine.js";
import { createShare, createUserGrant, deleteShare, deleteUserGrant, explain, listObjectTypes, listShares, listUserGrants } from "./admin.js";

export function createAccessRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);
  const tenantOf = (req) => req.tenantId ?? null;

  // The caller's own read scope, for consumers that enforce access themselves (the AI platform). No extra permission needed.
  router.get("/scope", authAsync, wrap(async (req, res) => res.json(await effectiveReadScope(db, req.actor, tenantOf(req)))));

  router.get("/object-types", authAsync, scoped("iam.access.shares", null, "read"), wrap(async (_req, res) => res.json({ items: listObjectTypes() })));

  router.get("/user-grants", authAsync, scoped("iam.access.grants", null, "read"), wrap(async (req, res) => res.json(await listUserGrants(db, tenantOf(req), { userId: req.query.userId }))));
  router.post("/user-grants", authAsync, scoped("iam.access.grants", null, "create"), wrap(async (req, res) => res.status(201).json(await createUserGrant(db, tenantOf(req), req.actor, req.ip, req.body || {}))));
  router.delete("/user-grants/:id", authAsync, scoped("iam.access.grants", null, "delete"), wrap(async (req, res) => res.json(await deleteUserGrant(db, tenantOf(req), req.actor, req.ip, req.params.id))));

  router.get("/shares", authAsync, scoped("iam.access.shares", null, "read"), wrap(async (req, res) => res.json(await listShares(db, tenantOf(req), { objectType: req.query.objectType, objectId: req.query.objectId }))));
  router.post("/shares", authAsync, scoped("iam.access.shares", null, "create"), wrap(async (req, res) => res.status(201).json(await createShare(db, tenantOf(req), req.actor, req.ip, req.body || {}))));
  router.delete("/shares/:id", authAsync, scoped("iam.access.shares", null, "delete"), wrap(async (req, res) => res.json(await deleteShare(db, tenantOf(req), req.actor, req.ip, req.params.id))));

  router.get("/explain", authAsync, scoped("iam.access.explain", null, "read"), wrap(async (req, res) =>
    res.json(await explain(db, tenantOf(req), { userId: req.query.userId, resource: req.query.resource, action: req.query.action, objectType: req.query.objectType || null, objectId: req.query.objectId || null }))
  ));

  return router;
}
