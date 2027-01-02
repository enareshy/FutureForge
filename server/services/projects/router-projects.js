// Projects API (docs/superpowers/specs/2026-12-30-projects-design.md). Mounted by app.js behind the standard chain: authentication, usage metering,
// the customer's module licence and the installation entitlement. Reading projects is iam.projects.projects read (everyone with a persona);
// opening and keeping them is create/update; closing, losing and cancelling is iam.projects.close execute.
import { createScopedGuard } from "../access-control/guard.js";
import { HttpError } from "../../validation.js";
import { PROJECTS_RESOURCES as R, SOURCE_MODULE } from "./constants.js";
import { createProject, getProject, listCustomers, listPeople, listProjects, listTeamMembers, moveProject, setMembers, updateProject } from "./projects.js";
import { addExpense, listExpenses, removeExpense } from "./expenses.js";
import { costCsv, projectCost } from "./cost.js";
import { copyProductForProject, projectProducts, useProduct } from "./products.js";
import { projectGraph } from "./graph.js";
import { projectAlerts, projectProgress } from "./progress.js";

export function createProjectsRouter({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);
  const gate = (resource, action) => [authAsync, scoped(resource, undefined, action)];
  const tenantOf = (req) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer before working with projects");
    return Number(req.tenantId);
  };

  router.get("/health", authAsync, scoped(R.overview, undefined, "read"), wrap(async (_req, res) => res.json({ status: "ok", source_module: SOURCE_MODULE })));

  router.get("/", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await listProjects(db, tenantOf(req), { status: req.query.status, q: req.query.q, customer: req.query.customer, mine: req.query.mine, person: req.query.person, page: req.query.page, pageSize: req.query.pageSize ?? req.query.page_size }, req.actor))));
  router.post("/", ...gate(R.projects, "create"), wrap(async (req, res) => res.status(201).json(await createProject(db, tenantOf(req), req.body || {}, req.actor, req.ip))));
  // the people a team is chosen from, for those who may change a team (before /:ref, which would take "people" for a project number)
  router.get("/people", ...gate(R.projects, "update"), wrap(async (req, res) => res.json(await listPeople(db, tenantOf(req), { q: req.query.q }))));
  // the people on projects, for the list's team member filter (everyone who reads projects sees these names on the list already)
  // the customers that have projects, for the list's customer filter
  router.get("/customers", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await listCustomers(db, tenantOf(req)))));
  router.get("/team-members", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await listTeamMembers(db, tenantOf(req)))));
  router.get("/:ref", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await getProject(db, tenantOf(req), req.params.ref))));
  router.patch("/:ref", ...gate(R.projects, "update"), wrap(async (req, res) => res.json(await updateProject(db, tenantOf(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.put("/:ref/members", ...gate(R.projects, "update"), wrap(async (req, res) => res.json(await setMembers(db, tenantOf(req), req.params.ref, (req.body || {}).user_ids, req.actor, req.ip))));
  for (const [path, to] of [["close", "CLOSED"], ["lost", "LOST"], ["cancel", "CANCELLED"]]) {
    router.post(`/:ref/${path}`, ...gate(R.close, "execute"), wrap(async (req, res) => res.json(await moveProject(db, tenantOf(req), req.params.ref, to, req.body || {}, req.actor, req.ip))));
  }

  // cost and margin; other direct costs (who may record them is checked in the service: finance, the planning head or the project's manager)
  router.get("/:ref/cost", ...gate(R.costs, "read"), wrap(async (req, res) => res.json(await projectCost(db, tenantOf(req), req.params.ref))));
  router.get("/:ref/cost.csv", ...gate(R.costs, "read"), wrap(async (req, res) => {
    const cost = await projectCost(db, tenantOf(req), req.params.ref);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${cost.project.number}-cost.csv"`);
    res.send(costCsv(cost));
  }));
  // the graph of everything linked to the project, its progress and its alerts
  router.get("/:ref/graph", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await projectGraph(db, tenantOf(req), req.params.ref, req.actor))));
  router.get("/:ref/progress", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await projectProgress(db, tenantOf(req), req.params.ref))));
  router.get("/:ref/alerts", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await projectAlerts(db, tenantOf(req), req.params.ref))));
  // products: owned, used unchanged (linked) and copied to be changed (the copy needs the right to create items, checked in the service)
  router.get("/:ref/products", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await projectProducts(db, tenantOf(req), req.params.ref))));
  router.post("/:ref/products", ...gate(R.projects, "update"), wrap(async (req, res) => res.json(await useProduct(db, tenantOf(req), req.params.ref, (req.body || {}).item, req.actor, req.ip))));
  router.post("/:ref/products/copy", ...gate(R.projects, "read"), wrap(async (req, res) => res.status(201).json(await copyProductForProject(db, tenantOf(req), req.params.ref, (req.body || {}).item, { item_number: (req.body || {}).item_number }, req.actor, req.ip))));
  // other direct costs are cost: listed with the cost right, like the cost view (recording them is checked in the service)
  router.get("/:ref/expenses", ...gate(R.costs, "read"), wrap(async (req, res) => res.json(await listExpenses(db, tenantOf(req), req.params.ref))));
  router.post("/:ref/expenses", ...gate(R.projects, "read"), wrap(async (req, res) => res.status(201).json(await addExpense(db, tenantOf(req), req.params.ref, req.body || {}, req.actor, req.ip))));
  router.delete("/:ref/expenses/:id", ...gate(R.projects, "read"), wrap(async (req, res) => res.json(await removeExpense(db, tenantOf(req), req.params.ref, req.params.id, req.actor, req.ip))));

  return router;
}
