// HTTP API of the control plane.
//
//   GET  /v1/route/:slug                       public, rate limited: where does this customer log in (cell URL and region)
//   everything else under /v1/admin/*          Authorization: Bearer <CONTROL_PLANE_ADMIN_TOKEN>; 503 when no token is set
//
//   GET/POST /v1/admin/cells                   list / add;  PUT /v1/admin/cells/:code/status
//   GET/POST /v1/admin/tenants                 list / create (placement + provisioning in the chosen cell)
//   GET  /v1/admin/tenants/:slug               one customer with cell and entitlements;  .../events  its history
//   POST /v1/admin/tenants/:slug/provision     retry provisioning;  .../suspend, .../resume
//   PUT/DELETE /v1/admin/tenants/:slug/modules/:code     entitlement (pushed to the cell)
//   GET  /v1/admin/tenants/:slug/usage?from&to;  POST .../usage/pull
//   POST /v1/admin/reconcile                   run the retry pass now
import { createHash, timingSafeEqual } from "node:crypto";
import express from "express";
import rateLimit from "express-rate-limit";
import { ControlPlaneError } from "./service.js";

const digest = (s) => createHash("sha256").update(String(s)).digest();

export function createControlPlaneApp({ service, env = process.env, routeLimitPerMinute = 120 }) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  app.get("/health", (_req, res) => res.json({ ok: true }));

  app.get(
    "/v1/route/:slug",
    rateLimit({ windowMs: 60_000, limit: routeLimitPerMinute, standardHeaders: true, legacyHeaders: false }),
    wrap(async (req, res) => {
      res.set("cache-control", "public, max-age=30");
      res.json(await service.route(req.params.slug));
    })
  );

  const admin = express.Router();
  admin.use((req, _res, next) => {
    const expected = env.CONTROL_PLANE_ADMIN_TOKEN;
    if (!expected) return next(new ControlPlaneError(503, "The control plane has no admin token configured"));
    const header = req.headers.authorization || "";
    const given = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!given || !timingSafeEqual(digest(given), digest(expected))) return next(new ControlPlaneError(401, "Unauthorized"));
    next();
  });

  admin.get("/cells", wrap(async (_req, res) => res.json({ items: await service.listCells() })));
  admin.post("/cells", wrap(async (req, res) => res.status(201).json(await service.addCell(req.body))));
  admin.put("/cells/:code/status", wrap(async (req, res) => res.json(await service.setCellStatus(req.params.code, req.body?.status))));

  admin.get("/tenants", wrap(async (req, res) => res.json({ items: await service.listTenants({ status: req.query.status || null, cell: req.query.cell || null }) })));
  admin.post("/tenants", wrap(async (req, res) => res.status(201).json(await service.createTenant(req.body))));
  admin.get("/tenants/:slug", wrap(async (req, res) => res.json(await service.getTenant(req.params.slug))));
  admin.get("/tenants/:slug/events", wrap(async (req, res) => res.json({ items: await service.events(req.params.slug, req.query.limit) })));
  admin.post("/tenants/:slug/provision", wrap(async (req, res) => res.json(await service.provision((await service.getTenant(req.params.slug)).id))));
  admin.post("/tenants/:slug/suspend", wrap(async (req, res) => res.json(await service.setSuspended(req.params.slug, true))));
  admin.post("/tenants/:slug/resume", wrap(async (req, res) => res.json(await service.setSuspended(req.params.slug, false))));
  admin.post("/tenants/:slug/move", wrap(async (req, res) => res.status(201).json(await service.startMove(req.params.slug, req.body))));
  admin.post("/tenants/:slug/move/complete", wrap(async (req, res) => res.json(await service.completeMove(req.params.slug, req.body))));
  admin.post("/tenants/:slug/move/cancel", wrap(async (req, res) => res.json(await service.cancelMove(req.params.slug))));
  admin.get("/tenants/:slug/moves", wrap(async (req, res) => res.json({ items: await service.moves(req.params.slug) })));
  admin.put("/tenants/:slug/modules/:code", wrap(async (req, res) => res.json(await service.setEntitlement(req.params.slug, req.params.code, req.body))));
  admin.delete("/tenants/:slug/modules/:code", wrap(async (req, res) => res.json(await service.removeEntitlement(req.params.slug, req.params.code))));
  admin.get("/tenants/:slug/usage", wrap(async (req, res) => res.json(await service.usageReport(req.params.slug, { from: req.query.from, to: req.query.to }))));
  admin.post("/tenants/:slug/usage/pull", wrap(async (req, res) => res.json(await service.pullUsage(req.params.slug))));
  admin.post("/reconcile", wrap(async (_req, res) => res.json(await service.reconcile())));
  app.use("/v1/admin", admin);

  app.use((err, _req, res, _next) => {
    if (err instanceof ControlPlaneError) return res.status(err.status).json({ error: err.message, ...err.detail });
    if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON" });
    console.error("[control-plane]", err);
    res.status(500).json({ error: "Internal error" });
  });
  return app;
}
