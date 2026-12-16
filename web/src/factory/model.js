// Pure helpers for the Factory page: the tree, the floor plan and its isometric ("3D") projection. The plan comes from each node's and resource's
// `metadata.layout` ({ x, y, w, d, h? } in metres from the corner of the parent); whatever has none is placed automatically, so a factory with no
// geometry at all still gets a readable plan. Nothing here talks to the server.

export const SLAB = { SITE: 0.4, AREA: 0.8, FLOOR: 1.2, LINE: 1.6, CELL: 2 };
const MACHINE = { w: 3, d: 2, h: 2.4 };
const RESOURCE_SIZE = { MACHINE, ROBOT: { w: 2, d: 2, h: 2.6 }, TOOL: { w: 1, d: 1, h: 0.8 }, FIXTURE: { w: 1.5, d: 1.5, h: 0.8 }, GAUGE: { w: 1, d: 1, h: 0.8 }, OPERATOR: { w: 1, d: 1, h: 1.7 } };
const PAD = 2;
const ROW_WIDTH = 60;
const MIN_NODE = { w: 12, d: 8 };

const layoutOf = (item) => {
  const l = item?.metadata?.layout;
  return l && Number.isFinite(l.w) && Number.isFinite(l.d) ? l : null;
};
const sizeOfResource = (r) => {
  const l = layoutOf(r);
  const base = RESOURCE_SIZE[r.resource_type] || MACHINE;
  return { w: l?.w ?? base.w, d: l?.d ?? base.d, h: l?.h ?? base.h };
};

/** Every node of the forest, depth first, with its depth and path of ids. */
export function flattenTree(items, depth = 0, path = []) {
  const out = [];
  for (const node of items || []) {
    const here = [...path, node.id];
    out.push({ ...node, depth, path: here });
    out.push(...flattenTree(node.children, depth + 1, here));
  }
  return out;
}

export function findNode(items, id) {
  return flattenTree(items).find((n) => n.id === id) || null;
}

/** Resources grouped by the node they stand at. */
export function resourcesByNode(resources) {
  const map = new Map();
  for (const r of resources || []) {
    if (r.node_id == null) continue;
    if (!map.has(r.node_id)) map.set(r.node_id, []);
    map.get(r.node_id).push(r);
  }
  return map;
}

// Size of a node: its own layout if it has one, otherwise what its contents need (rows of at most ROW_WIDTH metres).
function measure(node, byNode, memo) {
  if (memo.has(node.id)) return memo.get(node.id);
  const own = layoutOf(node);
  let size;
  if (own) size = { w: own.w, d: own.d };
  else {
    const items = [
      ...(node.children || []).map((c) => measure(c, byNode, memo)),
      ...(byNode.get(node.id) || []).map((r) => ({ w: sizeOfResource(r).w + 1, d: sizeOfResource(r).d + 1 })),
    ];
    if (!items.length) size = { ...MIN_NODE };
    else {
      let x = 0;
      let rowDepth = 0;
      let width = 0;
      let depth = 0;
      for (const it of items) {
        if (x > 0 && x + it.w > ROW_WIDTH) {
          depth += rowDepth + PAD;
          width = Math.max(width, x - PAD);
          x = 0;
          rowDepth = 0;
        }
        x += it.w + PAD;
        rowDepth = Math.max(rowDepth, it.d);
      }
      width = Math.max(width, x - PAD);
      depth += rowDepth;
      size = { w: Math.max(MIN_NODE.w, width + 2 * PAD), d: Math.max(MIN_NODE.d, depth + 2 * PAD) };
    }
  }
  memo.set(node.id, size);
  return size;
}

/**
 * Boxes for the floor plan of a node and everything below it. Each box: { key, kind, id, code, label, type, status, x, y, z, w, d, h, depth } with
 * x, y absolute in metres. `z` is the height of the floor it stands on.
 */
export function buildPlan(root, resources) {
  if (!root) return [];
  const byNode = resourcesByNode(resources);
  const memo = new Map();
  const boxes = [];
  const place = (node, ox, oy, z, depth, size) => {
    const slab = SLAB[node.node_type] ?? 1;
    boxes.push({ key: `node:${node.id}`, kind: "node", id: node.id, code: node.code, label: node.name || node.code, type: node.node_type, status: node.status, x: ox, y: oy, z, w: size.w, d: size.d, h: slab, depth });
    const top = z + slab;
    let x = PAD;
    let y = PAD;
    let rowDepth = 0;
    const flow = (w, d) => {
      if (x > PAD && x + w > size.w - PAD && x + w > ROW_WIDTH) {
        x = PAD;
        y += rowDepth + PAD;
        rowDepth = 0;
      }
      const at = { x, y };
      x += w + PAD;
      rowDepth = Math.max(rowDepth, d);
      return at;
    };
    for (const child of node.children || []) {
      const own = layoutOf(child);
      const s = measure(child, byNode, memo);
      const at = own ? { x: own.x, y: own.y } : flow(s.w, s.d);
      place(child, ox + at.x, oy + at.y, top, depth + 1, s);
    }
    for (const r of byNode.get(node.id) || []) {
      const own = layoutOf(r);
      const s = sizeOfResource(r);
      const at = own ? { x: own.x, y: own.y } : flow(s.w + 1, s.d + 1);
      boxes.push({ key: `resource:${r.id}`, kind: "resource", id: r.id, code: r.code, label: r.name || r.code, type: r.resource_type, status: r.status, x: ox + at.x, y: oy + at.y, z: top, w: s.w, d: s.d, h: s.h, depth: depth + 1, nodeId: node.id, r: own?.r || 0, saved: own?.model || null, zone: own?.zone || null, name: r.name, placed: Boolean(own), ox, oy });
    }
  };
  place(root, 0, 0, 0, 0, measure(root, byNode, memo));
  return boxes;
}

const C30 = Math.cos(Math.PI / 6);
const S30 = Math.sin(Math.PI / 6);
/** Screen point of a plan point (metres) at height z; `scale` pixels per metre. */
export const project = (x, y, z, scale = 6) => [(x - y) * C30 * scale, (x + y) * S30 * scale - z * scale];

/** Faces of a box as polygon point lists, painted back to front: left (front-left), right (front-right), top. */
export function boxFaces(b, scale = 6) {
  const p = (x, y, z) => project(x, y, z, scale);
  const x2 = b.x + b.w;
  const y2 = b.y + b.d;
  const z2 = b.z + b.h;
  return {
    left: [p(b.x, y2, b.z), p(x2, y2, b.z), p(x2, y2, z2), p(b.x, y2, z2)],
    right: [p(x2, b.y, b.z), p(x2, y2, b.z), p(x2, y2, z2), p(x2, b.y, z2)],
    top: [p(b.x, b.y, z2), p(x2, b.y, z2), p(x2, y2, z2), p(b.x, y2, z2)],
  };
}

/** Back-to-front order: lower floors first, then by distance from the viewer (further x + y is nearer). */
export function paintOrder(boxes) {
  return [...boxes].sort((a, b) => a.z - b.z || a.x + a.y + a.w + a.d - (b.x + b.y + b.w + b.d) || a.depth - b.depth);
}

export const pointsText = (points) => points.map(([x, y]) => `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`).join(" ");

/** The viewBox that fits every box, with a margin. */
export function viewBoxOf(boxes, scale = 6, margin = 24) {
  if (!boxes.length) return "0 0 100 60";
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    for (const face of Object.values(boxFaces(b, scale))) {
      for (const [x, y] of face) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
  }
  return `${Math.floor(minX - margin)} ${Math.floor(minY - margin)} ${Math.ceil(maxX - minX + 2 * margin)} ${Math.ceil(maxY - minY + 2 * margin)}`;
}

/** The id of the node a click on a box means: a node is itself, a resource is the node it stands at. */
export const nodeOfBox = (b) => (b.kind === "node" ? b.id : b.nodeId);

/** Share of machines (resources of type MACHINE) per status at and below the nodes, for a short caption. */
export function summarise(resources) {
  const machines = (resources || []).filter((r) => r.resource_type === "MACHINE");
  return { machines: machines.length, active: machines.filter((m) => m.status === "ACTIVE").length, other: machines.filter((m) => m.status !== "ACTIVE").length };
}

/** For a node's KPI table: the analytics lines (grouped by machine) that belong to resources in the list. */
export function kpiLines(analytics, resources) {
  const codes = new Set((resources || []).map((r) => r.code));
  return (analytics?.groups || []).filter((g) => codes.has(g.key));
}
