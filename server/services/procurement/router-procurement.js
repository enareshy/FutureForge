// Procurement API. Mounted by app.js behind the standard chain: authentication, usage metering, the customer's module
// licence and the installation entitlement. Inside the router, use the scoped guard so department users reach their own
// records, and follow the record recipe in docs/ACCESS_MANAGEMENT.md for every record type you add.
import { delegatorsOf } from "./cost-centres.js";
import { createScopedGuard } from "../access-control/guard.js";
import { OBJECT_TYPES } from "../mes-core/constants.js";
import { listAgreements } from "../mes-core/procurement.js";
import { HttpError } from "../../validation.js";
import * as Process from "../change/process.js";
import { PROCUREMENT_RESOURCES as R, INVOICE_OBJECT, ORDER_OBJECT, REQUISITION_OBJECT, SOURCE_MODULE } from "./constants.js";
import * as Approval from "./approval.js";
import * as Centres from "./cost-centres.js";
import * as Contracts from "./contracts.js";
import * as Extras from "./sourcing-extras.js";
import * as Analytics from "./analytics.js";
import * as VendorCatalogue from "./vendor-catalogue.js";
import * as Edi from "./edi.js";
import * as Numbering from "./numbering.js";
import { setupStatus } from "./setup.js";
import * as Portal from "./portal.js";
import * as Mail from "./mail.js";
import * as PortalFiles from "./portal-files.js";
import * as Templates from "./templates.js";
import * as Sources from "./sources.js";
import { analyticsTable, toCsv } from "./csv.js";
import * as Inspection from "./inspection.js";
import * as Invoices from "./invoices.js";
import * as Payments from "./payments.js";
import * as Orders from "./orders.js";
import * as Path from "./path.ts";
import * as Outside from "./outside-processing.js";
import * as Rates from "./rates.js";
import * as Returns from "./returns.js";
import * as Req from "./requisitions.js";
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

  // Supplier portal, the buyer's side: who may sign in for a vendor, what vendors asked to change, and what they did.
  const portal = (action) => [authAsync, scoped(R.vendorPortal, OBJECT_TYPES.vendor, action)];
  router.get("/portal/vendors/:ref/users", ...portal("read"), send((req, t) => Portal.listUsers(db, t, req.params.ref)));
  router.post("/portal/vendors/:ref/users", ...portal("update"), send((req, t) => Portal.inviteUser(db, t, req.params.ref, req.body || {}, { actor: req.actor, ip: req.ip }), 201));
  router.post("/portal/vendors/:ref/users/:id/reinvite", ...portal("update"), send((req, t) => Portal.reinviteUser(db, t, req.params.ref, req.params.id, { actor: req.actor, ip: req.ip })));
  router.post("/portal/vendors/:ref/users/:id/disable", ...portal("update"), send((req, t) => Portal.setUserStatus(db, t, req.params.ref, req.params.id, "DISABLED", { actor: req.actor, ip: req.ip })));
  router.post("/portal/vendors/:ref/users/:id/enable", ...portal("update"), send((req, t) => Portal.setUserStatus(db, t, req.params.ref, req.params.id, "ACTIVE", { actor: req.actor, ip: req.ip })));
  router.get("/portal/vendors/:ref/activity", ...portal("read"), send((req, t) => Portal.portalLog(db, t, req.params.ref, { limit: req.query.limit })));
  router.post("/portal/vendors/:ref/users/:id/reset-two-factor", ...portal("update"), send((req, t) => Portal.resetTwoFactor(db, t, req.params.ref, req.params.id, { actor: req.actor, ip: req.ip })));
  router.get("/portal/settings", authAsync, scoped(R.vendorPortal, undefined, "read"), send((_req, t) => Mail.getPortalSettings(db, t)));
  router.put("/portal/settings", authAsync, scoped(R.vendorPortal, undefined, "update"), send((req, t) => Mail.updatePortalSettings(db, t, req.body || {})));
  router.get("/portal/vendors/:ref/files", ...portal("read"), send((req, t) => PortalFiles.listVendorFiles(db, t, req.params.ref)));
  router.get("/portal/files/:id/download", authAsync, scoped(R.vendorPortal, undefined, "read"), wrap(async (req, res) => PortalFiles.sendDownload(res, await PortalFiles.downloadForBuyer(db, tenantOf(req), req.params.id))));
  router.get("/portal/mail", authAsync, scoped(R.vendorPortal, undefined, "read"), send((req, t) => Mail.mailLog(db, t, { limit: req.query.limit })));
  router.get("/catalogue/vendor-lists", authAsync, scoped(R.agreements, undefined, "read"), send((req, t) => VendorCatalogue.listCatalogue(db, t, { vendor: req.query.vendor, q: req.query.q })));
  router.put("/vendors/:code/catalogue", authAsync, scoped(R.agreements, undefined, "update"), send((req, t) => VendorCatalogue.applyEntry(db, t, req.params.code, req.body || {}, req.actor, req.ip)));
  router.get("/setup", authAsync, scoped(R.admin, undefined, "read"), send((_req, t) => setupStatus(db, t)));
  router.get("/numbering", authAsync, scoped(R.admin, undefined, "read"), send((_req, t) => Numbering.getNumbering(db, t)));
  router.put("/numbering", authAsync, scoped(R.admin, undefined, "update"), send((req, t) => Numbering.updateNumbering(db, t, req.body || {}, req.actor, req.ip)));
  router.get("/edi/partners", authAsync, scoped(R.vendorPortal, undefined, "read"), send((_req, t) => Edi.listPartners(db, t)));
  router.get("/vendors/:code/edi", authAsync, scoped(R.vendorPortal, undefined, "read"), send((req, t) => Edi.getPartner(db, t, req.params.code)));
  router.put("/vendors/:code/edi", authAsync, scoped(R.vendorPortal, undefined, "update"), send((req, t) => Edi.savePartner(db, t, req.params.code, req.body || {}, req.actor, req.ip)));
  router.post("/vendors/:code/edi/key", authAsync, scoped(R.vendorPortal, undefined, "update"), send((req, t) => Edi.rotateKey(db, t, req.params.code, req.actor, req.ip)));
  router.get("/edi/documents", authAsync, scoped(R.vendorPortal, undefined, "read"), send((req, t) => Edi.listDocuments(db, t, { vendor: req.query.vendor, direction: req.query.direction, status: req.query.status })));
  router.get("/edi/documents/:id", authAsync, scoped(R.vendorPortal, undefined, "read"), send((req, t) => Edi.getDocument(db, t, req.params.id)));
  router.post("/edi/orders/:ref/generate", authAsync, scoped(R.vendorPortal, undefined, "update"), send((req, t) => Edi.generateForOrder(db, t, req.params.ref, req.actor, req.ip), 201));
  router.get("/portal/requests", authAsync, scoped(R.vendorPortal, undefined, "read"), send((req, t) => Portal.listChangeRequests(db, t, { status: req.query.status })));
  router.post("/portal/requests/:id/decide", authAsync, scoped(R.vendorPortal, undefined, "update"), send((req, t) => Portal.decideChangeRequest(db, t, req.params.id, req.body || {}, req.actor, req.ip)));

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
  // Inspection plans (how much of a delivery is checked) are kept by quality as well as by procurement's administrators.
  const inspectionOrAdmin = (req, res, next) => scoped(R.admin, undefined, "update")(req, res, (e) => (e ? scoped(R.inspection, undefined, "update")(req, res, next) : next()));
  // Reorder points are kept by stores as well as by procurement's administrators: either right is enough.
  const stockOrAdmin = (req, res, next) => scoped(R.admin, undefined, "update")(req, res, (e) => (e ? scoped("iam.mes-core.inventory", undefined, "update")(req, res, next) : next()));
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

  // ── Exchange rates, cost centres, delegations (read by everyone in the module; administrators change them) ──
  router.get("/exchange-rates", ...read, send((req, t) => Rates.listRates(db, t, { from: req.query.from, to: req.query.to })));
  router.post("/exchange-rates", ...admin("create"), send((req, t) => Rates.saveRate(db, t, req.body || {}, req.actor, req.ip), 201));
  router.post("/exchange-rates/import", ...admin("create"), send((req, t) => Rates.importRates(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/cost-centres", ...read, send((req, t) => Centres.listCentres(db, t, { all: req.query.all === "1" })));
  router.post("/cost-centres", ...admin("create"), send((req, t) => Centres.saveCentre(db, t, req.body || {}, req.actor, req.ip), 201));
  router.post("/cost-centres/import", ...admin("create"), send((req, t) => Centres.importCentres(db, t, req.body || {}, req.actor, req.ip), 201));
  router.patch("/cost-centres/:id", ...admin("update"), send((req, t) => Centres.saveCentre(db, t, req.body || {}, req.actor, req.ip, req.params.id)));
  router.get("/delegations", ...read, send((req, t) => Centres.listDelegations(db, t, req.actor)));
  router.post("/delegations", ...read, send((req, t) => Centres.createDelegation(db, t, req.body || {}, req.actor, req.ip), 201));
  router.delete("/delegations/:id", ...read, send((req, t) => Centres.deleteDelegation(db, t, req.params.id, req.actor, req.ip)));

  // ── The approval matrix ──
  router.get("/templates", ...read, send(() => Templates.listTemplates()));
  router.post("/templates/:code/apply", ...admin("create"), send((req, t) => Templates.applyTemplate(db, t, req.params.code, req.body || {}, req.actor, req.ip)));
  router.get("/approval-rules", ...read, send((req, t) => Approval.listRules(db, t, req.query.kind)));
  router.post("/approval-rules", ...admin("create"), send((req, t) => Approval.saveRule(db, t, req.body || {}, req.actor, req.ip), 201));
  router.post("/approval-rules/test", ...admin("read"), send((req, t) => Approval.testRules(db, t, req.body || {})));
  router.patch("/approval-rules/:id", ...admin("update"), send((req, t) => Approval.saveRule(db, t, req.body || {}, req.actor, req.ip, req.params.id)));
  router.delete("/approval-rules/:id", ...admin("delete"), send((req, t) => Approval.deleteRule(db, t, req.params.id, req.actor, req.ip)));

  // ── The customer's requisition workflow (platform process engine) ──
  const kindFrom = (req) => {
    if (!Process.kindsOwnedBy("procurement").includes(req.params.kind)) throw new HttpError(404, `No workflow for "${req.params.kind}"`);
    return req.params.kind;
  };
  router.get("/workflows/vocabulary", ...admin("read"), wrap(async (_req, res) => res.json({ record_kinds: Process.kindsOwnedBy("procurement"), status_kinds: Process.STATUS_KINDS, guards: Process.GUARDS })));
  router.get("/workflows/:kind/in-use", ...read, send((req, t) => Process.workflowsInUseAsync(db, t, kindFrom(req))));
  router.get("/workflows/:kind", ...admin("read"), send(async (req, t) => { const k = kindFrom(req); return { published: await Process.publishedWorkflowAsync(db, t, k), draft: await Process.draftWorkflowAsync(db, t, k), versions: await Process.listWorkflowVersionsAsync(db, t, k), template: Process.TEMPLATES[k] }; }));
  router.put("/workflows/:kind", ...admin("update"), send((req, t) => Process.saveDraftAsync(db, t, kindFrom(req), req.body || {}, req.actor)));
  router.post("/workflows/:kind/publish", ...admin("update"), send((req, t) => Process.publishDraftAsync(db, t, kindFrom(req))));
  const procurementKinds = () => Process.kindsOwnedBy("procurement");
  router.get("/step-approvals", authAsync, send((req, t) => Process.listApprovalsAsync(db, t, req.actor, procurementKinds()).then((items) => ({ items }))));
  router.post("/step-approvals/:id/decide", authAsync, send((req, t) => Process.decideApprovalAsync(db, t, req.params.id, req.body?.decision, req.body?.reason, req.actor, req.ip, procurementKinds())));

  // ── Requisitions ──
  const reqs = (action) => [authAsync, scoped(R.requisitions, REQUISITION_OBJECT, action)];
  // A deputy (someone an approver named for a time) reaches the approval routes with no approval right of their own: the service decides
  // with the roles of whoever named them, and the history says on whose behalf. Anyone else is refused here as before.
  const orDeputy = (guard) => (req, res, next) => guard(req, res, async (error) => {
    if (!error || error.status !== 403 || !req.actor?.id) return next(error);
    try {
      if ((await delegatorsOf(db, req.tenantId, req.actor.id)).length) return next();
    } catch (e) {
      return next(e);
    }
    return next(error);
  });
  const approving = [authAsync, orDeputy(scoped(R.requisitionApproval, REQUISITION_OBJECT, "execute"))];
  // The reserved requisition sources: reorder points and released changes. Proposals are read on request; a person turns the ones they pick into a requisition.
  const sourcing = (action) => [authAsync, scoped(R.requisitions, undefined, action)];
  router.get("/reorder-points", ...sourcing("read"), send((_req, t) => Sources.listReorderPoints(db, t)));
  router.put("/reorder-points", authAsync, stockOrAdmin, send((req, t) => Sources.saveReorderPoint(db, t, req.body || {}, req.actor, req.ip)));
  router.delete("/reorder-points/:item", authAsync, stockOrAdmin, send((req, t) => Sources.deleteReorderPoint(db, t, req.params.item, req.actor, req.ip)));
  router.get("/reorder-proposals", authAsync, (req, res, next) => sourcing("read")[1](req, res, (e) => (e ? scoped("iam.mes-core.inventory", undefined, "read")(req, res, next) : next())), send((_req, t) => Sources.reorderProposals(db, t)));
  router.post("/reorder-proposals/requisition", ...reqs("create"), send((req, t) => Sources.createReorderRequisition(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/change-proposals", ...sourcing("read"), send((req, t) => Sources.changeProposals(db, t, { days: req.query.days })));
  router.post("/change-proposals/requisition", ...reqs("create"), send((req, t) => Sources.createChangeRequisition(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/requisitions", ...reqs("read"), send((req, t) => Req.listRequisitions(db, t, { status: req.query.status, q: req.query.q, mine: req.query.mine === "1", source_kind: req.query.source_kind, templates: req.query.templates === "1", page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size }, req.actor)));
  router.post("/requisitions", ...reqs("create"), send((req, t) => Req.createRequisition(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/requisitions/approvals", ...approving, send((req, t) => Req.approvalInbox(db, t, req.actor)));
  router.post("/requisitions/from-shortages", ...reqs("create"), send((req, t) => Req.createFromShortages(db, t, req.body || {}, req.actor, req.ip), 201));
  router.post("/requisitions/consolidate", ...reqs("update"), send((req, t) => Req.consolidateToSourcing(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/requisitions/:ref", ...reqs("read"), send((req, t) => Req.getRequisition(db, t, req.params.ref, req.actor)));
  router.patch("/requisitions/:ref", ...reqs("update"), send((req, t) => Req.updateRequisition(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/requisitions/:ref/steps/:code", ...reqs("read"), send((req, t) => Req.takeStep(db, t, req.params.ref, req.params.code, { reason: req.body?.reason }, req.actor, req.ip)));
  router.post("/requisitions/:ref/decide", ...approving, send((req, t) => Req.decideStage(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/requisitions/:ref/copy", ...reqs("create"), send((req, t) => Req.copyRequisition(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.post("/requisitions/:ref/template", ...reqs("create"), send((req, t) => Req.saveAsTemplate(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.get("/requisitions/:ref/attachments", ...reqs("read"), send((req, t) => Req.requireRow(db, t, req.params.ref).then((row) => Req.listAttachments(db, t, row.id))));
  router.post("/requisitions/:ref/attachments", ...reqs("update"), send((req, t) => Req.addAttachment(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.delete("/requisitions/:ref/attachments/:id", ...reqs("update"), send((req, t) => Req.removeAttachment(db, t, req.params.ref, req.params.id, req.actor, req.ip)));

  // ── Sourcing: files, questions and answers, addenda, rounds, ranking (phase 3) ──
  const src = (action) => [authAsync, scoped(R.sourcing, OBJECT_TYPES.sourcingEvent, action)];
  router.get("/sourcing/:ref/files", ...src("read"), send((req, t) => Extras.listFiles(db, t, req.params.ref)));
  router.post("/sourcing/:ref/files", ...src("update"), send((req, t) => Extras.addFile(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.delete("/sourcing/:ref/files/:id", ...src("update"), send((req, t) => Extras.removeFile(db, t, req.params.ref, req.params.id, req.actor, req.ip)));
  router.get("/sourcing/:ref/questions", ...src("read"), send((req, t) => Extras.listQuestions(db, t, req.params.ref)));
  router.post("/sourcing/:ref/questions", ...src("update"), send((req, t) => Extras.ask(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.post("/sourcing/:ref/questions/:id/answer", ...src("update"), send((req, t) => Extras.answer(db, t, req.params.ref, req.params.id, req.body || {}, req.actor, req.ip)));
  router.get("/sourcing/:ref/addenda", ...src("read"), send((req, t) => Extras.listAddenda(db, t, req.params.ref)));
  router.post("/sourcing/:ref/addenda", ...src("update"), send((req, t) => Extras.addAddendum(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.get("/sourcing/:ref/rounds", ...src("read"), send((req, t) => Extras.listRounds(db, t, req.params.ref)));
  router.post("/sourcing/:ref/rounds", ...src("update"), send((req, t) => Extras.startRound(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.get("/sourcing/:ref/ranking", ...src("read"), send((req, t) => Extras.ranking(db, t, req.params.ref, { rateDate: req.query.rate_date })));

  // ── Contracts and the catalogue (phase 3). Send, confirm, cancel and receipts are the /purchase-agreements steps. ──
  const agr = (action) => [authAsync, scoped(R.agreements, OBJECT_TYPES.purchaseAgreement, action)];
  const pageOf = (req) => ({ page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size });
  router.get("/contracts", ...agr("read"), send(async (req, t) => listAgreements(db, t, { kind: "CONTRACT", status: req.query.status, q: req.query.q, expiringWithin: req.query.expiring_within, ...pageOf(req) })));
  router.post("/contracts", ...agr("create"), send((req, t) => Contracts.createContract(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/contracts/:ref", ...agr("read"), send((req, t) => Contracts.getContract(db, t, req.params.ref)));
  router.patch("/contracts/:ref", ...agr("update"), send((req, t) => Contracts.updateContract(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/contracts/:ref/lines/import", ...agr("update"), send((req, t) => Contracts.importLines(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.get("/agreements/:ref/price", ...agr("read"), send((req, t) => Contracts.priceFor(db, t, req.params.ref, { item: req.query.item, quantity: req.query.quantity })));
  router.get("/catalogue", ...agr("read"), send((req, t) => Contracts.catalogue(db, t, { q: req.query.q, vendor: req.query.vendor, quantity: req.query.quantity, ...pageOf(req) })));

  // ── Purchase orders (phase 4) ──
  const ord = (action) => [authAsync, scoped(R.orders, ORDER_OBJECT, action)];
  const orderApproving = [authAsync, orDeputy(scoped(R.orderApproval, ORDER_OBJECT, "execute"))];
  router.get("/orders", ...ord("read"), send((req, t) => Orders.listOrders(db, t, { status: req.query.status, q: req.query.q, mine: req.query.mine === "1", vendor: req.query.vendor, view: req.query.view, page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size }, req.actor)));
  router.post("/orders", ...ord("create"), send((req, t) => Orders.createOrder(db, t, req.body || {}, req.actor, req.ip), 201));
  router.post("/orders/from-requisition", ...ord("create"), send((req, t) => Orders.createFromRequisition(db, t, req.body || {}, req.actor, req.ip), 201));
  router.post("/orders/from-agreement", ...ord("create"), send((req, t) => Orders.createFromAgreement(db, t, req.body || {}, req.actor, req.ip), 201));
  router.post("/orders/from-operation", ...ord("create"), send((req, t) => Orders.createFromOperation(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/outside", ...ord("read"), send((req, t) => Outside.listOutside(db, t, { workOrder: req.query.work_order, view: req.query.view })));
  router.post("/orders/:ref/outside/send", ...[authAsync, scoped(R.receipts, ORDER_OBJECT, "update")], send((req, t) => Outside.sendMaterial(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.post("/orders/:ref/outside/return", ...[authAsync, scoped(R.receipts, ORDER_OBJECT, "update")], send((req, t) => Outside.returnParts(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.post("/orders/import", ...ord("create"), send((req, t) => Orders.importOrder(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/orders/approvals", ...orderApproving, send((req, t) => Orders.approvalInbox(db, t, req.actor)));
  router.get("/orders/:ref", ...ord("read"), send((req, t) => Orders.getOrder(db, t, req.params.ref, req.actor)));
  router.patch("/orders/:ref", ...ord("update"), send((req, t) => Orders.updateOrder(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/orders/:ref/steps/:code", ...ord("read"), send((req, t) => Orders.takeStep(db, t, req.params.ref, req.params.code, { reason: req.body?.reason }, req.actor, req.ip)));
  router.post("/orders/:ref/decide", ...orderApproving, send((req, t) => Orders.decideStage(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/orders/:ref/acknowledge", ...ord("update"), send((req, t) => Orders.acknowledge(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/orders/:ref/remind", ...ord("update"), send((req, t) => Orders.remind(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/orders/:ref/amend", ...ord("update"), send((req, t) => Orders.amend(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.get("/orders/:ref/revisions", ...ord("read"), send((req, t) => Orders.listRevisions(db, t, req.params.ref)));
  router.post("/orders/:ref/revisions/:no/decide", ...orderApproving, send((req, t) => Orders.decideRevision(db, t, req.params.ref, req.params.no, req.body || {}, req.actor, req.ip)));
  router.get("/orders/:ref/print", ...ord("read"), send((req, t) => Orders.printable(db, t, req.params.ref)));
  router.get("/orders/:ref/receipts", ...[authAsync, scoped(R.receipts, ORDER_OBJECT, "read")], send((req, t) => Orders.receiptsOf(db, t, req.params.ref)));
  router.post("/orders/:ref/receipts", ...[authAsync, scoped(R.receipts, ORDER_OBJECT, "update")], send((req, t) => Orders.receive(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));

  // ── Receiving checks, inspection, tolerances and returns (phase 6) ──
  const insp = (action) => [authAsync, scoped(R.inspection, ORDER_OBJECT, action)];
  const rec = (action) => [authAsync, scoped(R.receipts, ORDER_OBJECT, action)];
  const retn = (action) => [authAsync, scoped(R.returns, ORDER_OBJECT, action)];
  router.get("/inspection-plans", authAsync, (req, res, next) => read[1](req, res, (e) => (e ? scoped(R.inspection, undefined, "read")(req, res, next) : next())), send((_req, t) => Inspection.listPlans(db, t)));
  router.post("/inspection-plans", authAsync, inspectionOrAdmin, send((req, t) => Inspection.savePlan(db, t, req.body || {}, req.actor, req.ip), 201));
  router.patch("/inspection-plans/:id", authAsync, inspectionOrAdmin, send((req, t) => Inspection.savePlan(db, t, req.body || {}, req.actor, req.ip, req.params.id)));
  router.delete("/inspection-plans/:id", authAsync, inspectionOrAdmin, send((req, t) => Inspection.deletePlan(db, t, req.params.id, req.actor, req.ip)));
  router.get("/tolerances", ...read, send((_req, t) => Inspection.listTolerances(db, t)));
  router.post("/tolerances", ...admin("create"), send((req, t) => Inspection.saveTolerance(db, t, req.body || {}, req.actor, req.ip), 201));
  router.delete("/tolerances/:id", ...admin("delete"), send((req, t) => Inspection.deleteTolerance(db, t, req.params.id, req.actor, req.ip)));
  router.get("/inspections", ...insp("read"), send((req, t) => Inspection.listInspections(db, t, { status: req.query.status })));
  router.get("/inspections/:id", ...insp("read"), send((req, t) => Inspection.getInspection(db, t, req.params.id)));
  router.post("/inspections/:id/decide", ...insp("execute"), send((req, t) => Inspection.decideInspection(db, t, req.params.id, req.body || {}, req.actor, req.ip)));
  router.get("/receiving/review", ...rec("read"), send((_req, t) => Inspection.reviewList(db, t)));
  router.post("/receipts/:id/review", ...rec("execute"), send((req, t) => Inspection.reviewReceipt(db, t, req.params.id, req.body || {}, req.actor, req.ip)));
  router.get("/orders/:ref/asn", ...ord("read"), send((req, t) => Inspection.listAsns(db, t, req.params.ref)));
  router.post("/orders/:ref/asn", ...ord("update"), send((req, t) => Inspection.addAsn(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  // ── The procurement path (D6): the plan's requisitions by supplier, in transit, the dock and the decision per lot ──
  router.get("/plan-requisitions", ...reqs("read"), send((req, t) => Path.planRequisitions(db, t, req.actor)));
  router.post("/plan-requisitions/approve-supplier", ...approving, send((req, t) => Path.approveSupplier(db, t, req.body || {}, req.actor, req.ip)));
  router.post("/orders/:ref/ship", ...ord("update"), send((req, t) => Path.markShipped(db, t, req.params.ref, req.body || {}, req.actor, req.ip), 201));
  router.get("/dock", ...rec("read"), send((_req, t) => Path.dockList(db, t)));
  router.get("/dock/:ref", ...rec("read"), send((req, t) => Path.receivingView(db, t, req.params.ref)));
  router.post("/inspections/:id/lot-decision", ...insp("execute"), send((req, t) => Path.decideLot(db, t, req.params.id, req.body || {}, req.actor, req.ip)));
  router.get("/returns", ...retn("read"), send((req, t) => Returns.listReturns(db, t, { status: req.query.status })));
  router.post("/returns", ...retn("create"), send((req, t) => Returns.createReturn(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/returns/:ref", ...retn("read"), send((req, t) => Returns.getReturn(db, t, req.params.ref)));
  router.post("/returns/:ref/ship", ...retn("update"), send((req, t) => Returns.shipReturn(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/returns/:ref/close", ...retn("update"), send((req, t) => Returns.closeReturn(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/returns/:ref/cancel", ...retn("update"), send((req, t) => Returns.cancelReturn(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));

  // ── Invoices: finance, the receiving plant, the three-way match and payment proposals (phase 7) ──
  const inv = (action) => [authAsync, scoped(R.invoices, INVOICE_OBJECT, action)];
  const site = (action) => [authAsync, scoped(R.invoiceSite, INVOICE_OBJECT, action)];
  const invPage = (req) => ({ page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size });
  router.get("/invoices", ...inv("read"), send((req, t) => Invoices.listInvoices(db, t, { status: req.query.status, view: req.query.view, q: req.query.q, vendor: req.query.vendor, ...invPage(req) })));
  router.post("/invoices", ...inv("create"), send((req, t) => Invoices.captureInvoice(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/invoices/received-not-invoiced", ...inv("read"), send((req, t) => Invoices.receivedNotInvoiced(db, t, { asOf: req.query.as_of })));
  router.get("/site-invoices", ...site("read"), send((req, t) => Invoices.listInvoices(db, t, { status: req.query.status, view: req.query.view, q: req.query.q, site: true, ...invPage(req) })));
  router.get("/site-invoices/:ref", ...site("read"), send((req, t) => Invoices.getInvoice(db, t, req.params.ref, { site: true })));
  router.post("/site-invoices/:ref/action", ...site("update"), send((req, t) => Invoices.siteAction(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.get("/invoices/:ref", ...inv("read"), send((req, t) => Invoices.getInvoice(db, t, req.params.ref)));
  router.post("/invoices/:ref/match", ...inv("update"), send((req, t) => Invoices.rematch(db, t, req.params.ref, req.actor, req.ip)));
  router.post("/invoices/:ref/match/waive", ...inv("update"), send((req, t) => Invoices.waiveMatch(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/invoices/:ref/resolve", ...inv("update"), send((req, t) => Invoices.resolveDispute(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/invoices/:ref/hold", ...inv("update"), send((req, t) => Invoices.holdInvoice(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/invoices/:ref/release", ...inv("update"), send((req, t) => Invoices.releaseInvoice(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/invoices/:ref/hand-off", ...inv("update"), send((req, t) => Invoices.handOff(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/invoices/:ref/paid", ...inv("update"), send((req, t) => Invoices.recordPaid(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.post("/invoices/:ref/cancel", ...inv("update"), send((req, t) => Invoices.cancelInvoice(db, t, req.params.ref, req.body || {}, req.actor, req.ip)));
  router.get("/payment-proposals", ...inv("read"), send((_req, t) => Payments.listProposals(db, t)));
  router.post("/payment-proposals", ...inv("create"), send((req, t) => Payments.createProposal(db, t, req.body || {}, req.actor, req.ip), 201));
  router.get("/payment-proposals/:ref", ...inv("read"), send((req, t) => Payments.getProposal(db, t, req.params.ref)));
  router.post("/payment-proposals/:ref/export", ...inv("update"), send((req, t) => Payments.exportProposal(db, t, req.params.ref, req.actor, req.ip)));

  // ── Analytics, scorecards and lookups (phase 8): read-only, inside the caller's departments ──
  const an = [authAsync, scoped(R.analytics, ORDER_OBJECT, "read")];
  // The same answers as a CSV file for a spreadsheet: add ?format=csv.
  const answer = (kind, fn) => wrap(async (req, res) => {
    const data = await fn(req, tenantOf(req));
    if (String(req.query.format || "").toLowerCase() !== "csv") return res.json(data);
    const { header, rows } = analyticsTable(kind, data);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="procurement-${kind}.csv"`);
    return res.send(`﻿${toCsv(header, rows)}
`);
  });
  router.get("/analytics/spend", ...an, answer("spend", (req, t) => Analytics.spend(db, t, { from: req.query.from, to: req.query.to, group: req.query.group, vendor: req.query.vendor, source: req.query.source })));
  router.get("/analytics/summaries", ...an, send((_req, t) => Analytics.summaryStatus(db, t)));
  router.post("/analytics/summaries/rebuild", authAsync, scoped(R.admin, undefined, "update"), send((req, t) => Analytics.rebuildSummaries(db, t, { months: req.body?.months })));
  router.get("/analytics/commitments", ...an, answer("commitments", (req, t) => Analytics.commitments(db, t, { vendor: req.query.vendor })));
  router.get("/analytics/savings", ...an, answer("savings", (req, t) => Analytics.savings(db, t, { from: req.query.from, to: req.query.to })));
  router.get("/analytics/cycle-times", ...an, answer("cycle-times", (req, t) => Analytics.cycleTimes(db, t, { from: req.query.from, to: req.query.to })));
  router.get("/analytics/vendors", ...an, answer("vendors", (req, t) => Analytics.scorecards(db, t, { from: req.query.from, to: req.query.to, vendor: req.query.vendor })));
  router.get("/analytics/vendors/:code/trend", ...an, send((req, t) => Analytics.vendorTrend(db, t, req.params.code, { months: req.query.months ?? 12 })));
  router.get("/analytics/work-orders/:ref/on-order", ...an, send((req, t) => Analytics.onOrderForWorkOrder(db, t, req.params.ref)));
  router.get("/analytics/items/:ref/cheapest-vendors", ...an, send((req, t) => Analytics.cheapestVendors(db, t, req.params.ref)));
  router.get("/analytics/trace/orders/:ref", ...an, send((req, t) => Analytics.traceOrder(db, t, req.params.ref)));

  return router;
}
