// The FR-036 operations (vendors, sourcing events, purchase agreements and their receipts), mounted on both the MES core router (the
// old paths, kept for one release) and the procurement router. Same handlers, same records, same permissions.
import * as Procurement from "../mes-core/procurement.js";
import { OBJECT_TYPES } from "../mes-core/constants.js";
import { PROCUREMENT_RESOURCES as PR } from "./constants.js";

export function mountCoreProcurementRoutes(router, { db, authAsync, scoped, wrap, prefix = "" }) {
  const tenantOf = (req) => req.tenantId ?? null;
  const A = (req) => [db, tenantOf(req)];
  const page = (req) => ({ page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size });
  // ── Procurement (FR-036): vendors, sourcing events, purchase agreements ──────
  const proc = (resource, type, action) => [authAsync, scoped(resource, type, action)];
  const vendorsR = (action) => proc(PR.vendors, OBJECT_TYPES.vendor, action);
  const sourcing = (action) => proc(PR.sourcing, OBJECT_TYPES.sourcingEvent, action);
  const agreements = (action) => proc(PR.agreements, OBJECT_TYPES.purchaseAgreement, action);
  const post = (path, guard, fn, status = 200) => router.post(path, ...guard, wrap(async (req, res) => res.status(status).json(await fn(req))));
  router.get(`${prefix}/vendors`, ...vendorsR("read"), wrap(async (req, res) => res.json(await Procurement.listVendors(...A(req), { status: req.query.status, q: req.query.q, ...page(req) }))));
  post(`${prefix}/vendors`, vendorsR("create"), (req) => Procurement.createVendor(...A(req), req.body || {}, req.actor, req.ip), 201);
  router.get(`${prefix}/vendors/:ref`, ...vendorsR("read"), wrap(async (req, res) => res.json(await Procurement.getVendor(...A(req), req.params.ref))));
  router.patch(`${prefix}/vendors/:ref`, ...vendorsR("update"), wrap(async (req, res) => res.json(await Procurement.updateVendor(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  post(`${prefix}/vendors/:ref/status`, vendorsR("read"), (req) => Procurement.setVendorStatus(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  router.get(`${prefix}/sourcing`, ...sourcing("read"), wrap(async (req, res) => res.json(await Procurement.listEvents(...A(req), { status: req.query.status, q: req.query.q, ...page(req) }))));
  post(`${prefix}/sourcing`, sourcing("create"), (req) => Procurement.createEvent(...A(req), req.body || {}, req.actor, req.ip), 201);
  router.get(`${prefix}/sourcing/:ref`, ...sourcing("read"), wrap(async (req, res) => res.json(await Procurement.getEvent(...A(req), req.params.ref))));
  router.patch(`${prefix}/sourcing/:ref`, ...sourcing("update"), wrap(async (req, res) => res.json(await Procurement.updateEvent(...A(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  post(`${prefix}/sourcing/:ref/bidders`, sourcing("update"), (req) => Procurement.addBidder(...A(req), req.params.ref, req.body || {}, req.actor, req.ip), 201);
  router.delete(`${prefix}/sourcing/:ref/bidders/:vendor`, ...sourcing("update"), wrap(async (req, res) => res.json(await Procurement.removeBidder(...A(req), req.params.ref, req.params.vendor, req.actor, req.ip))));
  post(`${prefix}/sourcing/:ref/issue`, sourcing("update"), (req) => Procurement.issueRfp(...A(req), req.params.ref, req.actor, req.ip));
  post(`${prefix}/sourcing/:ref/bids`, sourcing("update"), (req) => Procurement.recordBid(...A(req), req.params.ref, req.body || {}, req.actor, req.ip), 201);
  post(`${prefix}/sourcing/:ref/decline`, sourcing("update"), (req) => Procurement.declineBidder(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  router.get(`${prefix}/sourcing/:ref/comparison`, ...sourcing("read"), wrap(async (req, res) => res.json(await Procurement.comparison(...A(req), req.params.ref))));
  post(`${prefix}/sourcing/from-shortages`, sourcing("create"), (req) => Procurement.createFromShortages(...A(req), req.body || {}, req.actor, req.ip), 201);
  post(`${prefix}/sourcing/:ref/extend`, sourcing("update"), (req) => Procurement.extendBidding(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  post(`${prefix}/sourcing/:ref/close-bidding`, sourcing("update"), (req) => Procurement.closeBidding(...A(req), req.params.ref, req.actor, req.ip));
  post(`${prefix}/sourcing/:ref/technical-review`, sourcing("update"), (req) => Procurement.technicalReview(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  post(`${prefix}/sourcing/:ref/commercial-review`, sourcing("update"), (req) => Procurement.commercialReview(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  post(`${prefix}/sourcing/:ref/recommend`, sourcing("update"), (req) => Procurement.recommend(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  // deciding a recommendation is the approver's: the approval right is checked in the service (requireApprover), not the right to edit the event
  post(`${prefix}/sourcing/:ref/approve`, sourcing("read"), (req) => Procurement.approve(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  post(`${prefix}/sourcing/:ref/return`, sourcing("read"), (req) => Procurement.returnForReview(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  post(`${prefix}/sourcing/:ref/award`, sourcing("update"), (req) => Procurement.award(...A(req), req.params.ref, req.body || {}, req.actor, req.ip), 201);
  post(`${prefix}/sourcing/:ref/cancel`, sourcing("update"), (req) => Procurement.cancelEvent(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  router.get(`${prefix}/purchase-agreements`, ...agreements("read"), wrap(async (req, res) => res.json(await Procurement.listAgreements(...A(req), { status: req.query.status, q: req.query.q, ...page(req) }))));
  router.get(`${prefix}/purchase-agreements/:ref`, ...agreements("read"), wrap(async (req, res) => res.json(await Procurement.getAgreement(...A(req), req.params.ref))));
  router.get(`${prefix}/purchase-agreements/:ref/receipts`, ...agreements("read"), wrap(async (req, res) => res.json(await Procurement.receiptsOf(...A(req), req.params.ref))));
  post(`${prefix}/purchase-agreements/:ref/receipts`, agreements("update"), (req) => Procurement.receiveAgainstAgreement(...A(req), req.params.ref, req.body || {}, req.actor, req.ip), 201);
  post(`${prefix}/purchase-agreements/:ref/send`, agreements("update"), (req) => Procurement.sendToErp(...A(req), req.params.ref, req.actor, req.ip));
  post(`${prefix}/purchase-agreements/:ref/confirm`, agreements("update"), (req) => Procurement.confirmExecuted(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
  post(`${prefix}/purchase-agreements/:ref/cancel`, agreements("update"), (req) => Procurement.cancelAgreement(...A(req), req.params.ref, req.body || {}, req.actor, req.ip));
}
