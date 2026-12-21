// Personas (D1): the named kinds of person in a customer's company (Buyer, Planner, Machine operator ...). A persona gives each
// person their access and their home screen. See docs/PERSONAS.md.
//
// A persona is BACKED BY A GROUP (personas.group_id): its people are the group's members and its roles are granted to that group,
// so the existing access control (groups, roles, grants, the permission engine) keeps working unchanged. Everything here goes
// through those services; nothing writes permissions around them.
//
// Every customer receives the standard starting set (standard.json) once, then changes it freely. The set is data: the grants of
// a standard persona become the global role persona.<code>, created once and never touched again by the product.
// Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
import { readFileSync } from "node:fs";
import { queryAllAsync, queryOneAsync, runAsync, transactionAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { createGroupAsync, deleteGroupAsync, updateGroupAsync, addGroupMemberAsync, removeGroupMemberAsync } from "../groups.js";
import { createRoleAsync, assignGroupRoleAsync, unassignGroupRoleAsync } from "../roles.js";
import { grantRolePermissionAsync } from "../grants.js";
import { findResourceAsync, createPermissionAsync } from "../catalog.js";
import { createUserAsync } from "../users.js";
import { emitDomainEventAsync } from "../events/emit.js";

type Db = any;
type Actor = any;

const read = (name: string) => JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8"));
const STANDARD = read("standard.json");
const HOMES: Array<{ key: string; label: string; path: string }> = read("homes.json").homes;

export const STANDARD_VERSION: number = STANDARD.version;
/** Extra standard roles (standard.json extra_roles): rights a customer may take away from one persona by removing the role from it, without editing the persona's main role. */
interface ExtraRole { key: string; code: string; name: string; description: string; since: number; grants: Array<{ resource: string; actions: string[] }> }
const EXTRA_ROLES: ExtraRole[] = STANDARD.extra_roles ?? [];
const extraRolesOf = (p: any): string[] => p.extra_roles ?? [];
export const homes = () => HOMES;
export const standardPersonas = (): Array<{ code: string; name: string }> => STANDARD.personas.map((p: any) => ({ code: p.code, name: p.name }));

const CODE = /^[a-z][a-z0-9_]{0,31}$/;

export interface Persona {
  id: number;
  tenant_id: number;
  code: string;
  name: string;
  description: string;
  home_key: string;
  home_path: string;
  plan_owner: boolean;
  scope: Record<string, any>;
  group_id: number;
  standard_code: string | null;
  sort_order: number;
  people: number;
  roles: Array<{ id: number; code: string; name: string }>;
}

const pathOfHome = (key: string): string => HOMES.find((h) => h.key === key)?.path ?? "/";
const parse = (v: unknown): any => (typeof v === "string" ? JSON.parse(v) : v ?? {});
const groupCode = (tenantId: number, code: string) => `persona.${tenantId}.${code}`;

const actorName = (actor: Actor) => (actor?.username || actor?.email || (actor?.id !== undefined ? String(actor.id) : "")) as string;

async function event(db: Db, type: string, p: { id: number; tenant_id: number; code?: string }, payload: Record<string, any>, actor: Actor) {
  await emitDomainEventAsync(
    db,
    { event_type_code: type, category: "persona", source_module: "personas", source_system: "personas", source_object_type: "persona", source_object_id: p.id, tenant_id: p.tenant_id, payload: { persona_id: p.id, code: p.code, ...payload } },
    actor
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Standard roles (platform level, created once)
// ---------------------------------------------------------------------------------------------------------------

async function permissionId(db: Db, resourceId: number, action: string): Promise<number> {
  const row = await queryOneAsync(db, "SELECT id FROM permissions WHERE resource_id = $1 AND action = $2", [resourceId, action]);
  if (row) return Number(row.id);
  return Number((await createPermissionAsync(db, { resource_id: resourceId, action }, null, null)).id);
}

/** The resources the standard personas grant on that this installation does not have (yet): module resources appear when the app starts. */
export async function missingStandardResources(db: Db): Promise<string[]> {
  const wanted = [...new Set([...STANDARD.common_grants, ...STANDARD.personas.flatMap((p: any) => p.grants), ...EXTRA_ROLES.flatMap((r) => r.grants)].map((g: any) => g.resource as string))];
  const have = new Set((await queryAllAsync(db, `SELECT code FROM resources WHERE code IN (${wanted.map(() => "?").join(",")})`, wanted)).map((r: any) => r.code));
  return wanted.filter((c) => !have.has(c));
}

/**
 * The global role persona.<code> of each standard persona: created if missing, with the persona's grants plus the common ones. A role
 * that already exists is left exactly as it is (an operator may have edited it). Returns the role id by persona code, or null when
 * the installation does not have all the resources yet (the roles are then not created, so they are never created incomplete).
 */
export async function ensureStandardRoles(db: Db): Promise<Map<string, number> | null> {
  if ((await missingStandardResources(db)).length) return null;
  const ids = new Map<string, number>();
  const ensure = async (code: string, name: string, description: string, grants: Array<{ resource: string; actions: string[] }>) => {
    const existing = await queryOneAsync(db, "SELECT id FROM roles WHERE code = $1", [code]);
    if (existing) return Number(existing.id);
    const role = await createRoleAsync(db, { name, code, description }, null, null);
    for (const grant of grants) {
      const resource = await findResourceAsync(db, grant.resource);
      for (const action of grant.actions) {
        await grantRolePermissionAsync(db, role.id, { permission_id: await permissionId(db, Number(resource.id), action), effect: "allow", organization_id: 0 }, null, null, { returnList: false });
      }
    }
    return Number(role.id);
  };
  for (const p of STANDARD.personas) ids.set(p.code, await ensure(`persona.${p.code}`, `Persona: ${p.name}`, `Access of the standard persona ${p.name}`, [...STANDARD.common_grants, ...p.grants]));
  // extra roles are keyed by their own key (receiving_returns), which never clashes with a persona code
  for (const r of EXTRA_ROLES) ids.set(r.key, await ensure(r.code, r.name, r.description, r.grants));
  return ids;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------

async function rolesOf(db: Db, personaIds: number[]) {
  if (!personaIds.length) return new Map<number, Array<{ id: number; code: string; name: string }>>();
  const rows = await queryAllAsync(db, `SELECT pr.persona_id, r.id, r.code, r.name FROM persona_roles pr JOIN roles r ON r.id = pr.role_id WHERE pr.persona_id IN (${personaIds.map(() => "?").join(",")}) ORDER BY r.code`, personaIds);
  const out = new Map<number, Array<{ id: number; code: string; name: string }>>();
  for (const r of rows) out.set(Number(r.persona_id), [...(out.get(Number(r.persona_id)) ?? []), { id: Number(r.id), code: r.code, name: r.name }]);
  return out;
}

const shape = (r: any, people: number, roles: Array<{ id: number; code: string; name: string }>): Persona => ({
  id: Number(r.id), tenant_id: Number(r.tenant_id), code: r.code, name: r.name, description: r.description, home_key: r.home_key, home_path: pathOfHome(r.home_key),
  plan_owner: Boolean(r.plan_owner), scope: parse(r.scope_json), group_id: Number(r.group_id), standard_code: r.standard_code ?? null, sort_order: Number(r.sort_order), people, roles,
});

export async function listPersonas(db: Db, tenantId: number): Promise<Persona[]> {
  const rows = await queryAllAsync(
    db,
    `SELECT p.*, (SELECT count(*) FROM group_members gm WHERE gm.group_id = p.group_id) AS people
       FROM personas p WHERE p.tenant_id = $1 ORDER BY p.sort_order, p.code`,
    [tenantId]
  );
  const roles = await rolesOf(db, rows.map((r: any) => Number(r.id)));
  return rows.map((r: any) => shape(r, Number(r.people), roles.get(Number(r.id)) ?? []));
}

export async function getPersona(db: Db, tenantId: number, id: number): Promise<Persona> {
  const r = await queryOneAsync(db, "SELECT p.*, (SELECT count(*) FROM group_members gm WHERE gm.group_id = p.group_id) AS people FROM personas p WHERE p.tenant_id = $1 AND p.id = $2", [tenantId, id]);
  if (!r) throw new HttpError(404, "Persona not found");
  return shape(r, Number(r.people), (await rolesOf(db, [Number(r.id)])).get(Number(r.id)) ?? []);
}

export async function listPeople(db: Db, tenantId: number, id: number) {
  const p = await getPersona(db, tenantId, id);
  return queryAllAsync(
    db,
    `SELECT u.id, u.username, u.display_name, u.email, u.status, gm.added_at
       FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = $1 AND u.tenant_id = $2 ORDER BY u.display_name, u.id`,
    [p.group_id, tenantId]
  );
}

/** The people of the customer who are in no persona yet (what "Add person" offers first). */
export async function peopleWithoutPersona(db: Db, tenantId: number) {
  return queryAllAsync(
    db,
    `SELECT u.id, u.username, u.display_name, u.email FROM users u
      WHERE u.tenant_id = $1 AND u.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM group_members gm JOIN personas p ON p.group_id = gm.group_id WHERE gm.user_id = u.id AND p.tenant_id = $1)
      ORDER BY u.display_name, u.id`,
    [tenantId]
  );
}

/** The persona a person lands with: the lowest sort order of their personas (then code). Null when they have none. */
export async function personaOfUser(db: Db, tenantId: number, userId: number): Promise<Persona | null> {
  const r = await queryOneAsync(
    db,
    `SELECT p.*, 1 AS people FROM personas p JOIN group_members gm ON gm.group_id = p.group_id
      WHERE p.tenant_id = $1 AND gm.user_id = $2 ORDER BY p.sort_order, p.code LIMIT 1`,
    [tenantId, userId]
  );
  return r ? shape(r, Number(r.people), (await rolesOf(db, [Number(r.id)])).get(Number(r.id)) ?? []) : null;
}

/** What the signed-in person's home is: the key and web path of their persona, or the general workspace. */
export async function homeOf(db: Db, tenantId: number, userId: number) {
  const p = await personaOfUser(db, tenantId, userId);
  return { persona: p ? { id: p.id, code: p.code, name: p.name } : null, home_key: p?.home_key ?? "home", home_path: p?.home_path ?? "/", plan_owner: p?.plan_owner ?? false };
}

/** True when the person belongs to a persona flagged as the plan owner (read by the planning steps). */
export async function isPlanOwner(db: Db, tenantId: number, userId: number): Promise<boolean> {
  const r = await queryOneAsync(
    db,
    "SELECT 1 AS x FROM personas p JOIN group_members gm ON gm.group_id = p.group_id WHERE p.tenant_id = $1 AND gm.user_id = $2 AND p.plan_owner LIMIT 1",
    [tenantId, userId]
  );
  return Boolean(r);
}

// ---------------------------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------------------------

function checkInput(i: { code?: string; name?: string; home_key?: string }) {
  if (i.code !== undefined && !CODE.test(i.code)) throw new HttpError(400, "The code starts with a lower-case letter and holds lower-case letters, digits and _ (up to 32 characters)");
  if (i.name !== undefined && !String(i.name).trim()) throw new HttpError(400, "The persona needs a name");
  if (i.home_key !== undefined && !HOMES.some((h) => h.key === i.home_key)) throw new HttpError(400, `home_key must be one of ${HOMES.map((h) => h.key).join(", ")}`);
}

async function requireTenantRoles(db: Db, roleIds: number[]) {
  if (!roleIds.length) return;
  const found = await queryAllAsync(db, `SELECT id FROM roles WHERE id IN (${roleIds.map(() => "?").join(",")})`, roleIds);
  if (found.length !== new Set(roleIds).size) throw new HttpError(404, "Role not found");
}

export interface PersonaInput {
  code: string;
  name: string;
  description?: string;
  home_key?: string;
  plan_owner?: boolean;
  scope?: Record<string, any>;
  sort_order?: number;
  role_ids?: number[];
  standard_code?: string | null;
}

/** Create a persona and its backing group; its roles go to the group. */
export async function createPersona(db: Db, tenantId: number, input: PersonaInput, actor: Actor = null, ip: string | null = null): Promise<Persona> {
  checkInput(input);
  const roleIds = [...new Set((input.role_ids ?? []).map(Number))];
  await requireTenantRoles(db, roleIds);
  return transactionAsync(db, async () => {
    if (await queryOneAsync(db, "SELECT 1 AS x FROM personas WHERE tenant_id = $1 AND code = $2", [tenantId, input.code])) throw new HttpError(409, "A persona with this code already exists");
    const group = await createGroupAsync(db, { name: `Persona: ${input.name.trim()}`, code: groupCode(tenantId, input.code), description: `People who are ${input.name.trim()}`, organization_id: tenantId }, actor, ip);
    const next = Number((await queryOneAsync(db, "SELECT coalesce(max(sort_order), 0) + 10 AS n FROM personas WHERE tenant_id = $1", [tenantId])).n);
    const row = await queryOneAsync(
      db,
      `INSERT INTO personas (tenant_id, code, name, description, home_key, plan_owner, scope_json, group_id, standard_code, sort_order, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11) RETURNING id`,
      [tenantId, input.code, input.name.trim(), input.description ?? "", input.home_key ?? "home", Boolean(input.plan_owner), JSON.stringify(input.scope ?? {}), group.id, input.standard_code ?? null, input.sort_order ?? next, actorName(actor)]
    );
    const id = Number(row.id);
    for (const roleId of roleIds) await bindRole(db, tenantId, id, Number(group.id), roleId, actor, ip);
    const persona = await getPersona(db, tenantId, id);
    await event(db, "PersonaCreated", persona, { name: persona.name, home_key: persona.home_key, plan_owner: persona.plan_owner }, actor);
    return persona;
  });
}

async function bindRole(db: Db, tenantId: number, personaId: number, groupId: number, roleId: number, actor: Actor, ip: string | null) {
  await runAsync(db, "INSERT INTO persona_roles (tenant_id, persona_id, role_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [tenantId, personaId, roleId]);
  const has = await queryOneAsync(db, "SELECT 1 AS x FROM group_roles WHERE group_id = $1 AND role_id = $2 AND organization_id = 0", [groupId, roleId]);
  if (!has) await assignGroupRoleAsync(db, groupId, roleId, 0, actor, ip);
}

/** Change a persona: rename, description, home, plan-owner flag, scope, order. The code never changes. */
export async function updatePersona(db: Db, tenantId: number, id: number, input: Partial<PersonaInput>, actor: Actor = null, ip: string | null = null): Promise<Persona> {
  checkInput({ name: input.name, home_key: input.home_key });
  return transactionAsync(db, async () => {
    const cur = await getPersona(db, tenantId, id);
    const next = {
      name: input.name !== undefined ? input.name.trim() : cur.name,
      description: input.description ?? cur.description,
      home_key: input.home_key ?? cur.home_key,
      plan_owner: input.plan_owner ?? cur.plan_owner,
      scope: input.scope ?? cur.scope,
      sort_order: input.sort_order ?? cur.sort_order,
    };
    await runAsync(
      db,
      "UPDATE personas SET name = $3, description = $4, home_key = $5, plan_owner = $6, scope_json = $7::jsonb, sort_order = $8, updated_at = now() WHERE tenant_id = $1 AND id = $2",
      [tenantId, id, next.name, next.description, next.home_key, next.plan_owner, JSON.stringify(next.scope), next.sort_order]
    );
    if (next.name !== cur.name) await updateGroupAsync(db, cur.group_id, { name: `Persona: ${next.name}`, description: `People who are ${next.name}` }, actor, ip);
    const persona = await getPersona(db, tenantId, id);
    await event(db, "PersonaUpdated", persona, { name: persona.name, home_key: persona.home_key, plan_owner: persona.plan_owner }, actor);
    return persona;
  });
}

/** Make a new persona from an existing one: same roles, home, scope and description; no people, and not the plan owner. */
export async function copyPersona(db: Db, tenantId: number, id: number, input: { code: string; name: string }, actor: Actor = null, ip: string | null = null): Promise<Persona> {
  const src = await getPersona(db, tenantId, id);
  return createPersona(db, tenantId, { code: input.code, name: input.name, description: src.description, home_key: src.home_key, plan_owner: false, scope: src.scope, role_ids: src.roles.map((r) => r.id) }, actor, ip);
}

/** Replace the roles of a persona. The backing group follows, so everybody in the persona gains or loses that access at once. */
export async function setPersonaRoles(db: Db, tenantId: number, id: number, roleIds: number[], actor: Actor = null, ip: string | null = null): Promise<Persona> {
  const want = [...new Set(roleIds.map(Number))];
  await requireTenantRoles(db, want);
  return transactionAsync(db, async () => {
    const cur = await getPersona(db, tenantId, id);
    const have = cur.roles.map((r) => r.id);
    for (const roleId of want.filter((r) => !have.includes(r))) await bindRole(db, tenantId, id, cur.group_id, roleId, actor, ip);
    for (const roleId of have.filter((r) => !want.includes(r))) {
      await runAsync(db, "DELETE FROM persona_roles WHERE persona_id = $1 AND role_id = $2", [id, roleId]);
      await unassignGroupRoleAsync(db, cur.group_id, roleId, 0, actor, ip).catch(() => null);
    }
    const persona = await getPersona(db, tenantId, id);
    await event(db, "PersonaRolesChanged", persona, { roles: persona.roles.map((r) => r.code) }, actor);
    return persona;
  });
}

/** Delete a persona with nobody in it (move its people first, so nobody silently loses access). */
export async function deletePersona(db: Db, tenantId: number, id: number, actor: Actor = null, ip: string | null = null): Promise<void> {
  await transactionAsync(db, async () => {
    const cur = await getPersona(db, tenantId, id);
    if (cur.people > 0) throw new HttpError(409, `${cur.people} people are ${cur.name}; move them to another persona first`);
    await runAsync(db, "DELETE FROM persona_roles WHERE persona_id = $1", [id]);
    await runAsync(db, "DELETE FROM personas WHERE tenant_id = $1 AND id = $2", [tenantId, id]);
    await deleteGroupAsync(db, cur.group_id, actor, ip);
    await event(db, "PersonaDeleted", cur, {}, actor);
  });
}

/** Add a person: an existing user of the customer, or a new one (username, email, employee id, name, password). */
export async function addPerson(
  db: Db,
  tenantId: number,
  id: number,
  who: { user_id?: number; new_user?: { username: string; email: string; employee_id: string; display_name: string; password: string } },
  actor: Actor = null,
  ip: string | null = null
) {
  return transactionAsync(db, async () => {
    const persona = await getPersona(db, tenantId, id);
    let userId = who.user_id !== undefined ? Number(who.user_id) : NaN;
    if (who.new_user) {
      const u = await createUserAsync(db, { ...who.new_user, organization_id: tenantId, contextTenantId: tenantId }, actor, ip);
      userId = Number(u.id);
    }
    if (!Number.isInteger(userId)) throw new HttpError(400, "Name a person (user_id) or give the details of a new one (new_user)");
    const user = await queryOneAsync(db, "SELECT id, tenant_id, status FROM users WHERE id = $1", [userId]);
    if (!user || Number(user.tenant_id) !== tenantId) throw new HttpError(404, "Person not found");
    if (user.status !== "active") throw new HttpError(409, "This person is not active");
    await addGroupMemberAsync(db, persona.group_id, userId, actor, ip);
    await event(db, "PersonaPersonAdded", persona, { user_id: userId }, actor);
    return listPeople(db, tenantId, id);
  });
}

export async function removePerson(db: Db, tenantId: number, id: number, userId: number, actor: Actor = null, ip: string | null = null) {
  return transactionAsync(db, async () => {
    const persona = await getPersona(db, tenantId, id);
    await removeGroupMemberAsync(db, persona.group_id, userId, actor, ip);
    await event(db, "PersonaPersonRemoved", persona, { user_id: userId }, actor);
    return listPeople(db, tenantId, id);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The standard starting set
// ---------------------------------------------------------------------------------------------------------------

/**
 * Give a customer the standard personas, once. Returns how many were created (0 when the customer already had its set, or when the
 * installation is not ready yet). A customer that changed or deleted some later is not given them again.
 */
export async function ensureStandardPersonas(db: Db, tenantId: number, actor: Actor = null): Promise<number> {
  const setup = await queryOneAsync(db, "SELECT standard_version FROM persona_setup WHERE tenant_id = $1", [tenantId]);
  if (setup) {
    if (Number(setup.standard_version) < STANDARD_VERSION) await upgradeStandardPersonas(db, tenantId, actor);
    return 0;
  }
  const roles = await ensureStandardRoles(db);
  if (!roles) return 0; // not ready: module resources are created when the app starts; the next call tries again
  return transactionAsync(db, async () => {
    const claimed = await queryOneAsync(db, "INSERT INTO persona_setup (tenant_id, standard_version) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING tenant_id", [tenantId, STANDARD_VERSION]);
    if (!claimed) return 0;
    let order = 0;
    let made = 0;
    for (const p of STANDARD.personas) {
      order += 10;
      if (await queryOneAsync(db, "SELECT 1 AS x FROM personas WHERE tenant_id = $1 AND code = $2", [tenantId, p.code])) continue;
      await createPersona(db, tenantId, { code: p.code, name: p.name, description: p.description, home_key: p.home_key, plan_owner: p.plan_owner, role_ids: [roles.get(p.code)!, ...extraRolesOf(p).map((k) => roles.get(k)!)], standard_code: p.code, sort_order: order }, actor, null);
      made += 1;
    }
    return made;
  });
}

/**
 * Bring a customer's standard personas up to the current version of the set, once: an extra role added in a later version (its `since`) is given to the customer's
 * persona made from the standard one that lists it. It runs once per version (persona_setup.standard_version), so a role a customer's administrator removed later
 * stays removed. Personas the customer made itself, or whose standard one is gone, are left alone. Returns how many roles were given.
 */
export async function upgradeStandardPersonas(db: Db, tenantId: number, actor: Actor = null): Promise<number> {
  const roles = await ensureStandardRoles(db);
  if (!roles) return 0; // not ready yet: tried again on the next call
  return transactionAsync(db, async () => {
    const row = await queryOneAsync(db, "SELECT standard_version FROM persona_setup WHERE tenant_id = $1 FOR UPDATE", [tenantId]);
    if (!row || Number(row.standard_version) >= STANDARD_VERSION) return 0;
    const from = Number(row.standard_version);
    let given = 0;
    for (const p of STANDARD.personas) {
      const fresh = extraRolesOf(p).filter((k) => (EXTRA_ROLES.find((r) => r.key === k)?.since ?? 0) > from);
      if (!fresh.length) continue;
      const persona = await queryOneAsync(db, "SELECT id, group_id FROM personas WHERE tenant_id = $1 AND standard_code = $2", [tenantId, p.code]);
      if (!persona) continue;
      for (const k of fresh) {
        await bindRole(db, tenantId, Number(persona.id), Number(persona.group_id), roles.get(k)!, actor, null);
        given += 1;
      }
    }
    await runAsync(db, "UPDATE persona_setup SET standard_version = $2 WHERE tenant_id = $1", [tenantId, STANDARD_VERSION]);
    return given;
  });
}

/** For every customer that has not had its starting set yet (existing customers on upgrade), and every customer on an older version of it. Returns how many customers were set up. */
export async function ensureAllTenants(db: Db, actor: Actor = null): Promise<number> {
  for (const t of await queryAllAsync(db, "SELECT tenant_id FROM persona_setup WHERE standard_version < $1 ORDER BY tenant_id", [STANDARD_VERSION])) await upgradeStandardPersonas(db, Number(t.tenant_id), actor);
  const tenants = await queryAllAsync(db, "SELECT o.id FROM organizations o WHERE o.kind = 'tenant' AND NOT EXISTS (SELECT 1 FROM persona_setup s WHERE s.tenant_id = o.id) ORDER BY o.id");
  let n = 0;
  for (const t of tenants) if ((await ensureStandardPersonas(db, Number(t.id), actor)) > 0) n += 1;
  return n;
}

/** The roles a persona may be given: every role of the installation (id, code, name). */
export async function availableRoles(db: Db) {
  return queryAllAsync(db, "SELECT id, code, name FROM roles ORDER BY code");
}
