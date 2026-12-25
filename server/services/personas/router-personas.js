// REST router for personas (D1). Mounted at /api/personas and /api/v1/personas. Every route works on the SIGNED-IN customer's
// personas: the tenant comes from the session, never from the request. Managing personas and their people needs the
// iam.personas permission (a customer's administrator has it); /me is for everybody signed in.
import * as personas from "./index.ts";
import * as shell from "./shell.ts";
import * as missions from "../missions/index.ts";
import { myGame } from "../missions/rewards.ts";
import { chooseViewMode, viewModeOf, DEFAULT_VIEW_MODE } from "./viewMode.ts";
import { HttpError } from "../../validation.js";

const RESOURCE = "iam.personas";

export function createPersonasRouter({ express, db, authAsync, canAsync, wrap }) {
  const router = express.Router();
  const read = [authAsync, canAsync(RESOURCE, "read")];
  const write = (action) => [authAsync, canAsync(RESOURCE, action)];
  const tenantOf = (req) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer before managing personas");
    return Number(req.tenantId);
  };
  const idOf = (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(404, "Persona not found");
    return id;
  };

  // Where the signed-in person lands, and whether they are the plan owner. Any signed-in person.
  router.get("/me", authAsync, wrap(async (req, res) => {
    if (req.tenantId) await personas.ensureStandardPersonas(db, Number(req.tenantId), req.actor);
    res.json(req.tenantId ? await personas.homeOf(db, Number(req.tenantId), Number(req.actor.id)) : { persona: null, home_key: "home", home_path: "/", plan_owner: false });
  }));

  // The front page and menu of the signed-in person (D2): at most 5 cards and 7 menu entries, their customer's look.
  router.get("/shell", authAsync, wrap(async (req, res) => {
    if (!req.tenantId) return res.json({ persona: null, home_key: "home", home_path: "/", menu: [], cards: [], missions: { count: 0, to: "/workflows" }, alerts: { count: 0, to: "/notifications" }, brand: { name: "", logo_url: "", accent_color: "" }, view_mode: DEFAULT_VIEW_MODE });
    await personas.ensureStandardPersonas(db, Number(req.tenantId), req.actor);
    res.json({ ...(await shell.shellOf(db, Number(req.tenantId), req.actor)), view_mode: await viewModeOf(db, Number(req.tenantId), Number(req.actor.id)) });
  }));

  // The view the signed-in person chose: factory or classic. Only their own; any signed-in person. (Before /:id, which it would otherwise match.)
  router.put("/view-mode", authAsync, wrap(async (req, res) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer first");
    res.json(await chooseViewMode(db, Number(req.tenantId), req.actor, req.body?.mode));
  }));

  // Today's three missions of the signed-in person and the team board (D12). Any signed-in person; the board lists departments, not people, unless the customer chose otherwise.
  router.get("/missions", authAsync, wrap(async (req, res) => {
    if (!req.tenantId) return res.json({ enabled: false, items: [], points_today: 0 });
    await personas.ensureStandardPersonas(db, Number(req.tenantId), req.actor);
    const mine = await missions.missionsFor(db, Number(req.tenantId), req.actor);
    res.json({ ...mine, board: mine.enabled ? await missions.teamBoard(db, Number(req.tenantId), mine.day) : null });
  }));

  // D21: the signed-in person's own level, points this week and last rewards (nobody else's)
  router.get("/game", authAsync, wrap(async (req, res) => {
    if (!req.tenantId) throw new HttpError(409, "Select a customer first");
    res.json(await myGame(db, Number(req.tenantId), req.actor));
  }));
  router.get("/homes", ...read, wrap(async (_req, res) => res.json({ items: personas.homes() })));
  router.get("/roles", ...read, wrap(async (_req, res) => res.json({ items: await personas.availableRoles(db) })));
  router.get("/people/unassigned", ...read, wrap(async (req, res) => res.json({ items: await personas.peopleWithoutPersona(db, tenantOf(req)) })));

  router.get("/", ...read, wrap(async (req, res) => {
    await personas.ensureStandardPersonas(db, tenantOf(req), req.actor); // an existing customer gets its starting set the first time
    res.json({ items: await personas.listPersonas(db, tenantOf(req)) });
  }));
  router.get("/:id", ...read, wrap(async (req, res) => res.json(await personas.getPersona(db, tenantOf(req), idOf(req)))));

  router.post("/", ...write("create"), wrap(async (req, res) => {
    const b = req.body || {};
    res.status(201).json(await personas.createPersona(db, tenantOf(req), { code: b.code, name: b.name, description: b.description, home_key: b.home_key, plan_owner: b.plan_owner, scope: b.scope, role_ids: b.role_ids }, req.actor, req.ip));
  }));

  router.post("/:id/copy", ...write("create"), wrap(async (req, res) => {
    const b = req.body || {};
    res.status(201).json(await personas.copyPersona(db, tenantOf(req), idOf(req), { code: b.code, name: b.name }, req.actor, req.ip));
  }));

  router.put("/:id", ...write("update"), wrap(async (req, res) => {
    const b = req.body || {};
    res.json(await personas.updatePersona(db, tenantOf(req), idOf(req), { name: b.name, description: b.description, home_key: b.home_key, plan_owner: b.plan_owner, scope: b.scope, sort_order: b.sort_order }, req.actor, req.ip));
  }));

  router.put("/:id/roles", ...write("update"), wrap(async (req, res) => {
    if (!Array.isArray(req.body?.role_ids)) throw new HttpError(400, "role_ids must be a list");
    res.json(await personas.setPersonaRoles(db, tenantOf(req), idOf(req), req.body.role_ids, req.actor, req.ip));
  }));

  router.delete("/:id", ...write("delete"), wrap(async (req, res) => {
    await personas.deletePersona(db, tenantOf(req), idOf(req), req.actor, req.ip);
    res.json({ items: await personas.listPersonas(db, tenantOf(req)) });
  }));

  router.get("/:id/people", ...read, wrap(async (req, res) => res.json({ items: await personas.listPeople(db, tenantOf(req), idOf(req)) })));

  router.post("/:id/people", ...write("update"), wrap(async (req, res) => {
    const b = req.body || {};
    res.status(201).json({ items: await personas.addPerson(db, tenantOf(req), idOf(req), { user_id: b.user_id, new_user: b.new_user }, req.actor, req.ip) });
  }));

  router.delete("/:id/people/:userId", ...write("update"), wrap(async (req, res) => {
    res.json({ items: await personas.removePerson(db, tenantOf(req), idOf(req), Number(req.params.userId), req.actor, req.ip) });
  }));

  return router;
}
