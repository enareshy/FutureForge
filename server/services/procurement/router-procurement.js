// Procurement API. Mounted by app.js behind the standard chain: authentication, usage metering, the customer's module
// licence and the installation entitlement. Inside the router, use the scoped guard so department users reach their own
// records, and follow the record recipe in docs/ACCESS_MANAGEMENT.md for every record type you add.
import { createScopedGuard } from "../access-control/guard.js";
import { OBJECT_TYPES } from "../mes-core/constants.js";
import { PROCUREMENT_RESOURCES as R, SOURCE_MODULE } from "./constants.js";
import * as Master from "./master.js";
import { mountCoreProcurementRoutes } from "./routes-core.js";

export function createProcurementRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);
  const tenantOf = (req) => req.tenantId ?? null;
  const send = (fn, status = 200) => wrap(async (req, res) => res.status(status).json(await fn(req, tenantOf(req))));

  router.get(
    "/health",
    authAsync,
    scoped(R.overview, undefined, "read"),
    wrap(async (_req, res) => res.json({ status: "ok", source_module: SOURCE_MODULE }))
  );

  // The FR-036 operations (vendors, sourcing, agreements, receipts), now under this module's permissions.
  mountCoreProcurementRoutes(router, { db, authAsync, scoped, wrap });

  // Vendor master: profile, documents and the approved vendor list. Record rules come from the vendor itself.
  const vendors = (action) => [authAsync, scoped(R.vendors, OBJECT_TYPES.vendor, action)];
  router.get("/vendors/:ref/profile", ...vendors("read"), send((req, t) => Master.vendorProfile(db, t, req.params.ref)));
  router.patch("/vendors/:ref/profile", ...vendors("update"), send((req, t) => Master.updateVendorProfile(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.get("/vendors/:ref/documents", ...vendors("read"), send((req, t) => Master.listDocuments(db, t, req.params.ref)));
  router.post("/vendors/:ref/documents", ...vendors("update"), send((req, t) => Master.addDocument(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.patch("/vendors/:ref/documents/:id", ...vendors("update"), send((req, t) => Master.updateDocument(db, t, req.params.ref, req.params.id, req.body || {}, req.actor, req.ip)));
  router.delete("/vendors/:ref/documents/:id", ...vendors("update"), send((req, t) => Master.deleteDocument(db, t, req.params.ref, req.params.id, req.actor, req.ip)));
  router.get("/vendors/:ref/approved", ...vendors("read"), send((req, t) => Master.listApproved(db, t, req.params.ref)));
  router.post("/vendors/:ref/approved", ...vendors("update"), send((req, t) => Master.setApproved(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.delete("/vendors/:ref/approved/:id", ...vendors("update"), send((req, t) => Master.removeApproved(db, t, req.params.ref, req.params.id, req.actor, req.ip)));
  router.get("/items/:ref/vendors", ...vendors("read"), send((req, t) => Master.vendorsForItem(db, t, req.params.ref)));

  // Master data of the customer: anyone in the module can read it, the administrators change it.
  const read = [authAsync, scoped(R.overview, undefined, "read")];
  const admin = (action) => [authAsync, scoped(R.admin, undefined, action)];
  router.get("/categories", ...read, send((_req, t) => Master.listCategories(db, t)));
  router.post("/categories", ...admin("create"), send((req, t) => Master.saveCategory(db, t, req.body || {}, req.actor, req.ip), 201));
  router.patch("/categories/:id", ...admin("update"), send((req, t) => Master.saveCategory(db, t, req.body || {}, req.actor, req.ip, req.params.id)));
  router.get("/payment-terms", ...read, send((_req, t) => Master.listPaymentTerms(db, t)));
  router.post("/payment-terms", ...admin("create"), send((req, t) => Master.savePaymentTerms(db, t, req.body || {}, req.actor, req.ip), 201));
  router.patch("/payment-terms/:id", ...admin("update"), send((req, t) => Master.savePaymentTerms(db, t, req.body || {}, req.actor, req.ip, req.params.id)));
  router.get("/tax-profiles", ...read, send((_req, t) => Master.listTax(db, t)));
  router.post("/tax-profiles", ...admin("create"), send((req, t) => Master.saveTaxProfile(db, t, req.body || {}, req.actor, req.ip), 201));
  router.post("/tax-profiles/:id/codes", ...admin("create"), send((req, t) => Master.saveTaxCode(db, t, req.params.id, req.body || {}, req.actor, req.ip), 201));
  router.get("/settings", ...read, send((_req, t) => Master.getSettings(db, t)));
  router.patch("/settings", ...admin("update"), send((req, t) => Master.updateSettings(db, t, req.body || {}, req.actor, req.ip)));

  return router;
}
