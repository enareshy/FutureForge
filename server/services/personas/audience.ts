// Who is concerned by a change: the personas whose roles allow an action on a resource (or on a resource above it in the tree). Used to address live events
// (payload.persona_ids) so a person is told only what concerns their kind of work.
import { queryAllAsync } from "../../db-async.js";

type Db = any;

export async function personaIdsWith(db: Db, tenant: number, resource: string, action: string): Promise<number[]> {
  const rows = await queryAllAsync(
    db,
    `SELECT DISTINCT p.id FROM personas p JOIN persona_roles pr ON pr.persona_id = p.id JOIN role_permissions rp ON rp.role_id = pr.role_id AND rp.effect = 'allow'
       JOIN permissions pm ON pm.id = rp.permission_id JOIN resources r ON r.id = pm.resource_id
      WHERE p.tenant_id = ? AND pm.action = ? AND (r.code = ? OR ? LIKE r.code || '.%') ORDER BY p.id`,
    [tenant, action, resource, resource]
  );
  return rows.map((r: any) => Number(r.id));
}

/** The personas that care about one of several resources. */
export async function personaIdsWithAny(db: Db, tenant: number, resources: string[], action = "read"): Promise<number[]> {
  const all = await Promise.all(resources.map((r) => personaIdsWith(db, tenant, r, action)));
  return [...new Set(all.flat())].sort((a, b) => a - b);
}
