// Projects API (docs/superpowers/specs/2026-12-30-projects-design.md). Mounted by app.js behind the standard chain: authentication, usage metering,
// the customer's module licence and the installation entitlement. Reading projects is iam.projects.projects read (everyone with a persona);
// opening and keeping them is create/update; closing, losing and cancelling is iam.projects.close execute.
import { createScopedGuard } from "../access-control/guard.js";
import { HttpError } from "../../validation.js";
import { PROJECTS_RESOURCES as R, SOURCE_MODULE } from "./constants.js";
import { createProject, getProject, listProjects, moveProject, setMembers, updateProject } from "./projects.js";

export function createProjectsRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);
  const gate = (resource, action) => [authAsync, scoped(resource, undefined, action)];
  const tenantOf = (req) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer before working with projects");
    return Number(req.tenantId);
  };

  router.get("/health", authAsync, scoped(R.overview, undefined, "read"), wrap(async (_req, res) => res.json({ status: "ok", source_module: SOURCE_MODULE })));

  router.get("/", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await listProjects(db, tenantOf(req), { status: req.query.status, q: req.query.q, customer: req.query.customer, mine: req.query.mine, page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size }, req.actor))));
  router.post("/", ...gate(R.projects, "create"), wrap(async (req, res) => res.status(201).json(await createProject(db, tenantOf(req), req.body || {}, req.actor, req.ip))));
  router.get("/:ref", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await getProject(db, tenantOf(req), req.params.ref))));
  router.patch("/:ref", ...gate(R.projects, "update"), wrap(async (req, res) => res.json(await updateProject(db, tenantOf(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.put("/:ref/members", ...gate(R.projects, "update"), wrap(async (req, res) => res.json(await setMembers(db, tenantOf(req), req.params.ref, (req.body || {}).user_ids, req.actor, req.ip))));
  for (const [path, to] of [["close", "CLOSED"], ["lost", "LOST"], ["cancel", "CANCELLED"]]) {
    router.post(`/:ref/${path}`, ...gate(R.close, "execute"), wrap(async (req, res) => res.json(await moveProject(db, tenantOf(req), req.params.ref, to, req.body || {}, req.actor, req.ip))));
  }

  return router;
}
