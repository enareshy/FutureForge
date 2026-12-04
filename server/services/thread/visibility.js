// What a person may see of STORED digital thread data and of trace links.
//
// Live traversals check every node as they go (security.js). Saved snapshots, baselines, comparisons and trace-link lists are read
// back later, by someone who may not be the person who saved them, so they are judged again at read time against the reader's
// CURRENT access: a node the reader cannot open is left out, and so is every edge or link that touches it. A link is shown only
// when the reader can see both of its ends. With no actor (a system caller) nothing is filtered.
import { queryAllAsync } from "../../db-async.js";
import { filterRows } from "../access-control/engine.js";
import { createNodeAuthorizerAsync, asActor, filterNodesByRecordAccess, isProtectedRecordNode } from "./security.js";

const GENERIC_OBJECT_RESOURCE = "iam.objects.instances";
const GENERIC_OBJECT_TYPE = "business_object";

/** Keep the nodes the reader may open. `describe(node)` maps a stored row to { object_type, object_id, organization_id }. */
export async function visibleNodesAsync(db, tenantId, actor, nodes, describe) {
  const list = nodes || [];
  if (!actor?.id || !list.length) return list;
  const wrapped = list.map((node) => ({ ...describe(node), __row: node }));
  const authorizer = await createNodeAuthorizerAsync(db, actor, { tenantId });
  const kept = new Set((await authorizer.filterAsync(wrapped)).map((w) => w.__row));
  return list.filter((node) => kept.has(node));
}

/** Snapshot/baseline rows -> the minimal node shape the authorizer judges. */
export const snapshotNodeShape = (node) => ({
  object_type: node.source_object_type || node.node_type,
  object_id: node.source_object_id,
  organization_id: node.organization_id ?? null,
  node_ref: node.node_ref,
});

/**
 * Filter a stored graph for a reader: nodes they cannot open go, and edges lose their ends with them.
 * Returns { nodes, edges, hidden_nodes, hidden_edges }; the hidden counts are for the caller to flag the view as partial, never to show a number.
 */
export async function visibleGraphAsync(db, tenantId, actor, { nodes = [], edges = [] }) {
  if (!actor?.id) return { nodes, edges, hidden_nodes: 0, hidden_edges: 0 };
  const keptNodes = await visibleNodesAsync(db, tenantId, actor, nodes, snapshotNodeShape);
  const refs = new Set(keptNodes.map((n) => n.node_ref));
  const keptEdges = edges.filter((e) => refs.has(e.source_node_ref) && refs.has(e.target_node_ref));
  return { nodes: keptNodes, edges: keptEdges, hidden_nodes: nodes.length - keptNodes.length, hidden_edges: edges.length - keptEdges.length };
}

/** Business objects (the generic `objects` table) the reader may open, among `ids`: their department scope, grants and shares. */
export async function visibleBusinessObjectIdsAsync(db, tenantId, actor, ids) {
  const wanted = [...new Set((ids || []).map(Number).filter(Number.isInteger))];
  if (!actor?.id || !wanted.length) return new Set(wanted);
  const rows = await queryAllAsync(db, `SELECT id, organization_id FROM objects WHERE tenant_id = ? AND id IN (${wanted.map(() => "?").join(",")})`, [Number(tenantId), ...wanted]);
  const kept = await asActor(actor, () => filterRows(db, rows, { tenantId: Number(tenantId), resource: GENERIC_OBJECT_RESOURCE, objectType: GENERIC_OBJECT_TYPE }));
  return new Set(kept.map((r) => Number(r.id)));
}

/** Keep the trace links whose BOTH ends the reader may open. */
export async function visibleLinksAsync(db, tenantId, actor, links) {
  const list = links || [];
  if (!actor?.id || !list.length) return list;
  const ends = list.flatMap((l) => [Number(l.source?.id), Number(l.target?.id)]);
  const visible = await visibleBusinessObjectIdsAsync(db, tenantId, actor, ends);
  return list.filter((l) => visible.has(Number(l.source?.id)) && visible.has(Number(l.target?.id)));
}

export { filterNodesByRecordAccess, isProtectedRecordNode };
