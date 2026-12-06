// Supplier portal API, mounted at /api/v1/portal (docs/PROCUREMENT_PHASE9.md). It does not use the staff authentication chain at all: a vendor user signs
// in here, gets a portal token and sends it in `X-Portal-Token`. A staff session token is not accepted here and a portal token is not accepted anywhere else.
// The tenant comes from the vendor user, never from a header. Behind the sign-in the usual module metering, licence and entitlement apply.
import { HttpError } from "../../validation.js";
import * as Portal from "./portal.js";
import * as Files from "./portal-files.js";

export function createPortalRouter({ express, db, wrap, gates = [] }) {
  const router = express.Router();
  const ip = (req) => req.ip || null;
  // Never cached, never framed: this is a signed-in surface for people outside the customer.
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });

  router.post("/accept", wrap(async (req, res) => res.status(201).json(await Portal.acceptInvite(db, req.body || {}, ip(req)))));
  router.post("/login", wrap(async (req, res) => res.json(await Portal.login(db, req.body || {}, ip(req)))));

  const auth = wrap(async (req, _res, next) => {
    const token = req.headers["x-portal-token"];
    const ctx = typeof token === "string" ? await Portal.authenticate(db, token) : null;
    if (!ctx) throw new HttpError(401, "Sign in to the supplier portal");
    req.portal = ctx;
    req.portalToken = token;
    req.tenantId = ctx.tenantId;
    next();
  });
  // When the customer requires two-factor sign-in, a user who has not enrolled can do nothing but enrol (or look at who they are, or sign out).
  const enrolled = (req, _res, next) => (req.portal.mustEnrol && !/^\/(me|logout|two-factor)(\/|$)/.test(req.path) ? next(new HttpError(403, "Your customer requires two-factor sign-in: set it up first", { code: "two_factor_enrollment_required" })) : next());
  const door = [auth, enrolled, ...gates];
  const admin = (req, _res, next) => (req.portal.user.role === "ADMIN" ? next() : next(new HttpError(403, "Only a portal administrator of your company can do this")));
  const send = (fn, status = 200) => wrap(async (req, res) => res.status(status).json(await fn(req.portal, req)));

  router.get("/me", ...door, send((c) => Portal.me(c)));
  router.post("/two-factor/start", ...door, send((c) => Portal.startTwoFactor(db, c)));
  router.post("/two-factor/confirm", ...door, send((c, req) => Portal.confirmTwoFactor(db, c, req.body || {}, ip(req))));
  router.post("/two-factor/disable", ...door, send((c, req) => Portal.disableTwoFactor(db, c, req.body || {}, ip(req))));
  router.post("/logout", ...door, wrap(async (req, res) => res.json(await Portal.logout(db, req.portalToken))));

  // Colleagues: the vendor's own administrators manage their own company's users.
  router.get("/users", ...door, admin, send((c) => Portal.listUsers(db, c.tenantId, c.vendorCode)));
  router.post("/users", ...door, admin, send((c, req) => Portal.inviteUser(db, c.tenantId, c.vendorCode, req.body || {}, { ip: ip(req), byVendorUser: c.user }), 201));
  router.post("/users/:id/reinvite", ...door, admin, send((c, req) => Portal.reinviteUser(db, c.tenantId, c.vendorCode, req.params.id, { ip: ip(req), byVendorUser: c.user })));
  router.post("/users/:id/disable", ...door, admin, send((c, req) => Portal.setUserStatus(db, c.tenantId, c.vendorCode, req.params.id, "DISABLED", { ip: ip(req), byVendorUser: c.user })));
  router.post("/users/:id/reset-two-factor", ...door, admin, send((c, req) => Portal.resetTwoFactor(db, c.tenantId, c.vendorCode, req.params.id, { ip: ip(req), byVendorUser: c.user })));
  router.post("/users/:id/enable", ...door, admin, send((c, req) => Portal.setUserStatus(db, c.tenantId, c.vendorCode, req.params.id, "ACTIVE", { ip: ip(req), byVendorUser: c.user })));

  router.get("/rfqs", ...door, send((c) => Portal.listRfqs(db, c)));
  router.get("/rfqs/:ref", ...door, send((c, req) => Portal.getRfq(db, c, req.params.ref)));
  router.post("/rfqs/:ref/questions", ...door, send((c, req) => Portal.askQuestion(db, c, req.params.ref, req.body || {}, ip(req)), 201));
  router.post("/rfqs/:ref/bid", ...door, send((c, req) => Portal.submitBid(db, c, req.params.ref, req.body || {}, ip(req)), 201));
  router.post("/rfqs/:ref/decline", ...door, send((c, req) => Portal.declineRfq(db, c, req.params.ref, req.body || {}, ip(req))));

  router.get("/orders", ...door, send((c, req) => Portal.listOrders(db, c, { state: req.query.state })));
  router.get("/orders/:ref", ...door, send((c, req) => Portal.getOrder(db, c, req.params.ref)));
  router.post("/orders/:ref/acknowledge", ...door, send((c, req) => Portal.acknowledgeOrder(db, c, req.params.ref, req.body || {}, ip(req))));
  router.post("/orders/:ref/shipping-notices", ...door, send((c, req) => Portal.sendShippingNotice(db, c, req.params.ref, req.body || {}, ip(req)), 201));

  // Files: the bytes are the request body (a file's own content type), the name and purpose are in the query.
  const bytes = express.raw({ type: () => true, limit: Files.MAX_FILE_BYTES + 1024 });
  router.post("/files", ...door, bytes, send((c, req) => Files.uploadFile(db, c, { name: req.query.name, purpose: req.query.purpose, ref: req.query.ref, buffer: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0) }, ip(req)), 201));
  router.get("/files", ...door, send((c) => Files.listFiles(db, c)));
  router.get("/files/:id/download", ...door, wrap(async (req, res) => Files.sendDownload(res, await Files.downloadOwn(db, req.portal, req.params.id))));

  router.post("/invoices", ...door, send((c, req) => Portal.enterInvoice(db, c, req.body || {}, ip(req)), 201));
  router.get("/invoices", ...door, send((c) => Portal.listInvoices(db, c)));
  router.get("/invoices/:ref", ...door, send((c, req) => Portal.getInvoice(db, c, req.params.ref)));

  router.get("/profile", ...door, send((c) => Portal.myProfile(db, c)));
  router.post("/profile/requests", ...door, admin, send((c, req) => Portal.requestProfileChange(db, c, req.body || {}, ip(req)), 201));
  router.post("/documents/requests", ...door, send((c, req) => Portal.requestDocument(db, c, req.body || {}, ip(req)), 201));
  router.get("/catalogue", ...door, send((c) => Portal.myCatalogue(db, c)));
  router.post("/catalogue/requests", ...door, admin, send((c, req) => Portal.requestCatalogue(db, c, req.body || {}, ip(req)), 201));
  router.post("/requests/:id/withdraw", ...door, send((c, req) => Portal.withdrawRequest(db, c, req.params.id)));

  return router;
}
