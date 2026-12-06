// The EDI door for a vendor's system, mounted at /api/v1/edi (docs/PROCUREMENT_REMAINING_ROUND.md). A key in `X-EDI-Key` stands in for a sign-in; it belongs to one vendor and reaches only
// that vendor's orders. Neither a staff token nor a portal token is accepted here, and the key is accepted nowhere else. The same module metering, licence and entitlement apply as to the portal.
import { HttpError } from "../../validation.js";
import * as Edi from "./edi.js";

export function createEdiRouter({ express, db, wrap, gates = [] }) {
  const router = express.Router();
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  const auth = wrap(async (req, _res, next) => {
    const key = req.headers["x-edi-key"];
    if (typeof key !== "string" || !key) throw new HttpError(401, "Send the EDI key in X-EDI-Key");
    req.edi = await Edi.authenticateKey(db, key, req.ip || null);
    req.tenantId = req.edi.ctx.tenantId;
    next();
  });
  const door = [auth, ...gates];
  const text = express.text({ type: () => true, limit: Edi.MAX_DOC_BYTES + 1024 });

  router.get("/outbox", ...door, wrap(async (req, res) => res.json(await Edi.outbox(db, req.edi, { all: req.query.all === "1" }))));
  // A document sent as the request body: X12 text, or JSON.
  router.post("/inbox", ...door, text, wrap(async (req, res) => {
    const body = typeof req.body === "string" ? req.body : "";
    res.status(201).json(await Edi.receive(db, req.edi, body, req.ip || null));
  }));
  return router;
}
