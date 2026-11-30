// Route guard for record resources.
//
// The classic guard (middleware.js `requirePermission`) asks "does the user hold this permission in the organization
// named by the request?". For records that is the wrong question: the client should not choose the organization, and
// a department user must reach the records of their own department without saying so. This guard asks instead
// "does the user hold this permission anywhere, or have any record shared with them?" and lets the service make the
// precise per-record decision (access-control/engine.js).
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { hasAnyAccess } from "./engine.js";

export function createScopedGuard(db) {
  return (resource, objectType, action) => async (req, _res, next) => {
    try {
      if (!req.actor) return next(new HttpError(401, "Authentication required"));
      const allowed = await hasAnyAccess(db, req.actor, { tenantId: req.tenantId, resource, objectType, action });
      if (!allowed) {
        await writeAuditAsync(db, {
          actor: req.actor,
          action: "authz.deny",
          resourceType: "authorization",
          resourceId: resource,
          details: { action, reason: "no_scope" },
          ip: req.ip,
        }).catch(() => {});
        return next(new HttpError(403, "Forbidden", { reason: "no_scope", resource, action }));
      }
      req.authz = { allowed: true, decision: "allow", reason: "scoped", resource, action };
      return next();
    } catch (error) {
      return next(error);
    }
  };
}
