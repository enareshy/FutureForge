// What the quick builder does with the plant, apart from drawing it: which work centre a point belongs to, where an item may stand, and how a draft is saved.
import { canPlace, layoutPatch, newItem, GRID } from "./layoutStore.js";
import { kitItem } from "./kit.js";

const WORK_CENTRE = new Set(["LINE", "CELL"]);
const inside = (b, p) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.d;

/** The work centre (line or cell) at a point; when the point is on no work centre, the deepest hall or area there. */
export function nodeAt(boxes, point) {
  const nodes = boxes.filter((b) => b.kind === "node" && inside(b, point));
  const centres = nodes.filter((b) => WORK_CENTRE.has(b.type)).sort((a, b) => b.depth - a.depth);
  return centres[0] || nodes.sort((a, b) => b.depth - a.depth)[0] || null;
}

/** Try to put a new kit item at a point. Returns { item, check, node }; `check.ok` says whether it may stand there. */
export function tryPlace(boxes, items, kitKey, point, index) {
  const node = nodeAt(boxes, point);
  const item = newItem(kitKey, point, { index });
  if (!node) return { item, node: null, check: { ok: false, reason: "Drop it on the floor of a hall, line or cell.", clash: null } };
  item.nodeId = node.id;
  item.z = node.z + node.h;
  item.origin = { x: node.x, y: node.y };
  item.nodeCode = node.code;
  return { item, node, check: canPlace(items, item, { bounds: node, grid: GRID }) };
}

/** Move an item to a point (its corner snaps to the grid), keeping it on the same work centre, or the one it is dropped on. */
export function tryMove(boxes, items, item, point) {
  const node = nodeAt(boxes, point) || boxes.find((b) => b.kind === "node" && b.id === item.nodeId);
  const moved = { ...item, x: Math.round((point.x - item.w / 2) / GRID) * GRID, y: Math.round((point.y - item.d / 2) / GRID) * GRID, nodeId: node?.id ?? item.nodeId, z: node ? node.z + node.h : item.z, origin: node ? { x: node.x, y: node.y } : item.origin, nodeCode: node?.code ?? item.nodeCode };
  return { item: moved, node, check: canPlace(items, moved, { bounds: node, grid: GRID, ignoreId: item.key }) };
}

const codeFrom = (name, taken) => {
  const base = String(name || "MACHINE").toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "MACHINE";
  let code = base;
  for (let n = 2; taken.has(code); n += 1) code = `${base}-${n}`;
  return code;
};

/**
 * Save the draft: new machines are created, moved or renamed ones are updated. Each machine keeps the rest of its own `metadata`.
 * `api` is the mes helper object. Returns { saved, failed: [{ item, message }] } so one bad row does not lose the others.
 */
export async function saveDraft(api, draft, { resources = [], existingCodes = [] } = {}) {
  const taken = new Set(existingCodes.map((c) => String(c).toUpperCase()));
  const saved = [];
  const failed = [];
  for (const item of draft) {
    try {
      const layout = layoutPatch(item, item.origin);
      if (item.isNew) {
        const code = item.code ? String(item.code).toUpperCase() : codeFrom(item.name, taken);
        taken.add(code);
        const row = await api.createResource({ code, name: item.name, resource_type: "MACHINE", node_id: item.nodeId, metadata: { layout } });
        saved.push({ item, row });
      } else {
        const own = resources.find((r) => r.id === item.id);
        const row = await api.updateResource(item.id, { name: item.name, node_id: item.nodeId, metadata: { ...(own?.metadata || {}), layout } });
        saved.push({ item, row });
      }
    } catch (e) {
      failed.push({ item, message: e.message || "Not saved" });
    }
  }
  return { saved, failed };
}

export { kitItem };
