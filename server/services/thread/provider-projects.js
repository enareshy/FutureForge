// Projects provider for digital thread traversal (docs/superpowers/specs/2026-12-30-projects-design.md): a project is a thread node, so the digital
// thread can start from a customer contract. Edges are normalized source -> target:
//
//   project.owns   project -> its requirements, quotes, customer orders, products (PDM items) and work orders
//   project.uses   project -> a product another project owns that this project uses unchanged
//
// Only edges come from here for those records; their own providers (MES core, PDM, ...) make their nodes.
import { queryAllAsync } from "../../db-async.js";
import { nodeRef } from "./providers.js";
import { domainForType } from "./domains.js";

const TYPE = "project";
const marks = (ids) => ids.map(() => "?").join(",");
const idsOf = (refs) => [...new Set(refs.filter((r) => String(r.objectType || "").toLowerCase() === TYPE).map((r) => Number(r.objectId)).filter(Number.isFinite))];

function node(row, definition) {
  return {
    node_ref: nodeRef(TYPE, row.id),
    object_type: TYPE,
    object_id: String(row.id),
    source_object_type: TYPE,
    source_object_id: String(row.id),
    source_object_revision_id: "",
    organization_id: row.organization_id ?? null,
    site: "",
    node_type: TYPE,
    domain: domainForType(TYPE, definition),
    display_name: row.name,
    number: row.number,
    revision: "",
    lifecycle_state: row.status || "",
    metadata: { customer: row.customer, contract_ref: row.contract_ref || "" },
  };
}

function edge(type, sourceId, targetType, targetId, id) {
  return {
    source_node_ref: nodeRef(TYPE, sourceId),
    target_node_ref: nodeRef(targetType, targetId),
    relationship_type: type,
    relationship_id: String(id),
    relationship_direction: "OUT",
    source_revision: "",
    target_revision: "",
    effectivity: {},
    configuration: {},
    lifecycle_context: "",
    confidence: null,
    metadata: { provider: "projects" },
  };
}

// The records a project owns, with the thread type each is a node of.
const OWNED = [
  ["requirements", "requirement"],
  ["sales_quotes", "sales_quote"],
  ["ap_demand", "ap_demand"],
  ["pdm_items", "pdm_item"],
  ["mes_work_orders", "mes_work_order"],
];

export const projectsProvider = {
  code: "projects",
  name: "Projects",
  builtin: true,
  object_types: [TYPE],
  accepts(ref) {
    return String(ref?.objectType || "").toLowerCase() === TYPE;
  },
  neighbors() {
    return [];
  },
  async resolveManyAsync(db, tenantId, refs, context = {}) {
    const ids = idsOf(refs);
    if (!ids.length) return [];
    const rows = await queryAllAsync(db, `SELECT * FROM projects WHERE tenant_id = ? AND id IN (${marks(ids)})`, [Number(tenantId), ...ids]);
    return rows.filter((r) => context.includeInactive ?? true ? true : !["CLOSED", "LOST", "CANCELLED"].includes(r.status)).map((r) => node(r, context.definition));
  },
  async resolveAsync(db, tenantId, ref, context = {}) {
    return (await this.resolveManyAsync(db, tenantId, [ref], context))[0] || null;
  },
  async neighborsAsync(db, tenantId, refs) {
    const ids = idsOf(refs);
    if (!ids.length) return [];
    const tenant = Number(tenantId);
    const out = [];
    for (const [table, type] of OWNED) {
      for (const r of await queryAllAsync(db, `SELECT id, project_id FROM ${table} WHERE tenant_id = ? AND project_id IN (${marks(ids)})`, [tenant, ...ids])) {
        out.push(edge("project.owns", r.project_id, type, r.id, `${r.project_id}-${type}-${r.id}`));
      }
    }
    for (const r of await queryAllAsync(db, `SELECT project_id, item_id FROM project_products WHERE project_id IN (${marks(ids)})`, ids)) {
      out.push(edge("project.uses", r.project_id, "pdm_item", r.item_id, `${r.project_id}-uses-${r.item_id}`));
    }
    return out;
  },
};
