// Search for projects: a project is found by number, name, customer and contract number, with the same facets and authorization as every other
// record (the access registry maps the search type to the project record type). Asynchronous only: the resolver is registered at boot (no database
// work), the search type for each customer when the sample company or the search set-up runs (ensureProjectsSearchAsync).
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { registerObjectTypeAsync, tenantIdsAsync } from "../search/registry.js";
import { registerSourceResolver } from "../search/sources.js";
import { getObjectTypeAsync, registerObjectTypeAsync as registerSecurityObjectTypeAsync } from "../security/repository.js";
import { PROJECTS_RESOURCES as R, SOURCE_MODULE } from "./constants.js";

export const PROJECT_SEARCH = {
  code: "project",
  name: "Projects",
  description: "Customer contracts by number, name, customer and contract number.",
  source_module: SOURCE_MODULE,
  source_table: "projects",
  permission_resource: R.projects,
  title_attribute: "name",
  subtitle_attribute: "customer",
  summary_attribute: "contract_ref",
  body_attributes: ["number", "name", "customer", "contract_ref", "status"],
  facet_attributes: ["status"],
  filter_attributes: ["status", "organization_id", "customer"],
  display_order: 90,
};

const text = (parts) => parts.filter((p) => p != null && String(p).trim() !== "").map(String).join(" \n ").toLowerCase();

function toDocument(row, tenantId) {
  if (!row || (tenantId && Number(row.tenant_id) !== Number(tenantId))) return null;
  return {
    tenantId: row.tenant_id,
    organizationId: row.organization_id ?? null,
    objectType: "project",
    objectId: String(row.id),
    classification: "internal",
    scoreWeight: 1,
    code: row.number,
    title: `${row.number} ${row.name}`,
    subtitle: `${row.customer} · ${String(row.status).toLowerCase()}`,
    summary: row.contract_ref || "",
    searchableText: text([row.number, row.name, row.customer, row.contract_ref, row.status, row.notes]),
    status: row.status,
    ownerId: row.manager_user_id ?? null,
    tags: [row.status],
    attributes: { number: row.number, status: row.status, customer: row.customer, contract_ref: row.contract_ref || null, organization_id: row.organization_id ?? null },
  };
}

export function registerProjectSources() {
  registerSourceResolver("project", {
    code: "project",
    table: "projects",
    // the synchronous indexer is required to find these, but projects are indexed asynchronously only (no new synchronous database calls): it gets
    // no project ids, and an error, not an empty document, if asked for one, so a synchronous drain retries the change instead of removing the entry
    resolve: () => { throw new Error("Projects are indexed asynchronously"); },
    listIds: () => [],
    resolveAsync: async (db, objectId, { tenantId } = {}) => toDocument(await queryOneAsync(db, "SELECT * FROM projects WHERE id = ?", [Number(objectId)]), tenantId),
    listIdsAsync: (db, { tenantId, afterId = 0, limit = 200 } = {}) => queryAllAsync(db, "SELECT id, tenant_id FROM projects WHERE tenant_id = ? AND id > ? ORDER BY id LIMIT ?", [Number(tenantId), Number(afterId), Number(limit)]),
  });
  return ["project"];
}

/** The project search type for every customer that does not have it yet (idempotent). */
// Another server (or the boot of this one) may be setting the same customer up at the same moment: the one that loses the race finds the row made.
const madeMeanwhile = (error) => error?.code === "23505" || /UNIQUE violation|duplicate key/i.test(String(error?.message ?? ""));

export async function ensureProjectsSearchAsync(db) {
  registerProjectSources();
  let created = 0;
  for (const tenantId of await tenantIdsAsync(db)) {
    if (!(await queryOneAsync(db, "SELECT id FROM search_object_types WHERE code = 'project' AND tenant_id = ?", [Number(tenantId)]))) {
      try {
        await registerObjectTypeAsync(db, PROJECT_SEARCH, null, tenantId, null);
        created += 1;
      } catch (error) {
        if (!madeMeanwhile(error)) throw error;
      }
    }
    if (!(await getObjectTypeAsync(db, tenantId, "project"))) {
      try {
        await registerSecurityObjectTypeAsync(db, { object_type: "project", enforcement: "tenant", permission_resource: R.projects }, null, tenantId);
      } catch (error) {
        if (!madeMeanwhile(error)) throw error;
      }
    }
  }
  return { created };
}
