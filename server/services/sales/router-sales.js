// Sales quotes API (D3). Mounted by app.js behind the standard chain: authentication, usage metering, the customer's module licence and the installation
// entitlement. Each route is gated by its own permission resource: building quotes (iam.sales.quotes), the set-up of models and costs (iam.sales.admin) and the
// Sales head's decisions (iam.sales.quote-approval, also checked inside the approval when the quote needs the Sales head).
import { createScopedGuard } from "../access-control/guard.js";
import { HttpError } from "../../validation.js";
import { SALES_RESOURCES as R, SOURCE_MODULE } from "./constants.js";
import { configure, getModel, listCosts, listModels, saveCosts, saveModel } from "./configurator.ts";
import { approveQuote, closeQuote, createQuote, getQuote, listQuotes, previewLine, rejectQuote, remindQuote, sentBackCounts, submitQuote, updateQuote } from "./quotes.ts";
import { getSalesSettings } from "./settings.ts";
import { renderQuotePdf } from "./pdf.ts";
import { brandOf } from "../personas/shell.ts";

export function createSalesRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);
  const gate = (resource, action) => [authAsync, scoped(resource, undefined, action)];
  const tenantOf = (req) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer before working with quotes");
    return Number(req.tenantId);
  };

  router.get("/health", authAsync, scoped(R.overview, undefined, "read"), wrap(async (_req, res) => res.json({ status: "ok", source_module: SOURCE_MODULE })));

  // What can be quoted, and what a choice of options means (valid, or the rule broken; the bill and routing it resolves to)
  router.get("/models", ...gate(R.quotes, "read"), wrap(async (req, res) => res.json({ items: await listModels(db, tenantOf(req)) })));
  router.get("/models/:ref", ...gate(R.quotes, "read"), wrap(async (req, res) => res.json(await getModel(db, tenantOf(req), req.params.ref))));
  router.put("/models", ...gate(R.admin, "update"), wrap(async (req, res) => res.json(await saveModel(db, tenantOf(req), req.body || {}, req.actor, req.ip))));
  router.post("/configure", ...gate(R.quotes, "read"), wrap(async (req, res) => res.json(await configure(db, tenantOf(req), req.body || {}))));
  router.post("/preview", ...gate(R.quotes, "read"), wrap(async (req, res) => res.json(await previewLine(db, tenantOf(req), req.body || {}))));

  // Costs and rates, and the settings in force
  router.get("/costs", ...gate(R.admin, "read"), wrap(async (req, res) => res.json(await listCosts(db, tenantOf(req)))));
  router.put("/costs", ...gate(R.admin, "update"), wrap(async (req, res) => res.json(await saveCosts(db, tenantOf(req), req.body || {}, req.actor, req.ip))));
  router.get("/settings", ...gate(R.quotes, "read"), wrap(async (req, res) => res.json(await getSalesSettings(db, tenantOf(req)))));

  // Quotes
  router.get("/quotes", ...gate(R.quotes, "read"), wrap(async (req, res) => res.json(await listQuotes(db, tenantOf(req), { status: req.query.status, q: req.query.q, customer: req.query.customer, project: req.query.project, sentBackTo: req.query.sent_back_to, page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size }, req.actor))));
  router.post("/quotes", ...gate(R.quotes, "create"), wrap(async (req, res) => res.status(201).json(await createQuote(db, tenantOf(req), req.body || {}, req.actor, req.ip))));
  // how many quotes are sent back (to me; for the Sales head, all still waiting): the Sales menu, the quote list's tabs and the Sales office
  router.get("/quotes/sent-back/counts", ...gate(R.quotes, "read"), wrap(async (req, res) => res.json(await sentBackCounts(db, tenantOf(req), req.actor))));
  router.get("/quotes/:ref", ...gate(R.quotes, "read"), wrap(async (req, res) => res.json(await getQuote(db, tenantOf(req), req.params.ref, req.actor))));
  router.patch("/quotes/:ref", ...gate(R.quotes, "update"), wrap(async (req, res) => res.json(await updateQuote(db, tenantOf(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/quotes/:ref/submit", ...gate(R.quotes, "update"), wrap(async (req, res) => res.json(await submitQuote(db, tenantOf(req), req.params.ref, req.actor, req.ip, undefined, req.body || {}))));
  router.post("/quotes/:ref/approve", ...gate(R.quotes, "update"), wrap(async (req, res) => res.json(await approveQuote(db, tenantOf(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  // the Sales head reminds the maker of a quote sent back (the same right as rejecting)
  router.post("/quotes/:ref/remind", ...gate(R.approval, "execute"), wrap(async (req, res) => res.json(await remindQuote(db, tenantOf(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/quotes/:ref/reject", ...gate(R.approval, "execute"), wrap(async (req, res) => res.json(await rejectQuote(db, tenantOf(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.post("/quotes/:ref/won", ...gate(R.quotes, "update"), wrap(async (req, res) => res.json(await closeQuote(db, tenantOf(req), req.params.ref, "WON", req.body || {}, req.actor, req.ip))));
  router.post("/quotes/:ref/lost", ...gate(R.quotes, "update"), wrap(async (req, res) => res.json(await closeQuote(db, tenantOf(req), req.params.ref, "LOST", req.body || {}, req.actor, req.ip))));

  // The printable quote, laid out by the customer's template
  router.get("/quotes/:ref/pdf", ...gate(R.quotes, "read"), wrap(async (req, res) => {
    const tenant = tenantOf(req);
    const quote = await getQuote(db, tenant, req.params.ref);
    const settings = await getSalesSettings(db, tenant);
    const brand = await brandOf(db, tenant);
    const pdf = renderQuotePdf({ ...quote, lines: quote.lines.map((l) => ({ ...l, model_name: l.model_name, selection: l.breakdown?.selection ?? [] })) }, settings.quote_template, brand.name);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${quote.number}.pdf"`);
    res.send(pdf);
  }));

  return router;
}
