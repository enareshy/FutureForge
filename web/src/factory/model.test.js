import { describe, expect, it } from "vitest";
import { boxFaces, buildPlan, findNode, flattenTree, kpiLines, nodeOfBox, paintOrder, project, resourcesByNode, summarise, viewBoxOf } from "./model.js";

const machine = (id, node_id, over = {}) => ({ id, code: `M${id}`, name: `Machine ${id}`, resource_type: "MACHINE", status: "ACTIVE", node_id, metadata: {}, ...over });
const tree = () => [
  {
    id: 1, code: "SITE", name: "Site", node_type: "SITE", status: "ACTIVE", metadata: {},
    children: [
      { id: 2, code: "HALL", name: "Hall", node_type: "AREA", status: "ACTIVE", metadata: {}, children: [{ id: 3, code: "C1", name: "Cell", node_type: "CELL", status: "ACTIVE", metadata: {}, children: [] }] },
      { id: 4, code: "PAINT", name: "Paint", node_type: "AREA", status: "ACTIVE", metadata: { layout: { x: 40, y: 0, w: 20, d: 20 } }, children: [] },
    ],
  },
];

describe("the tree", () => {
  it("is flattened with depth and path, and a node is found by id", () => {
    const flat = flattenTree(tree());
    expect(flat.map((n) => [n.code, n.depth])).toEqual([["SITE", 0], ["HALL", 1], ["C1", 2], ["PAINT", 1]]);
    expect(flat[2].path).toEqual([1, 2, 3]);
    expect(findNode(tree(), 3).code).toBe("C1");
    expect(findNode(tree(), 99)).toBeNull();
  });
  it("groups resources by node", () => {
    const map = resourcesByNode([machine(1, 3), machine(2, 3), machine(3, null)]);
    expect(map.get(3)).toHaveLength(2);
    expect(map.has(null)).toBe(false);
  });
});

describe("the floor plan", () => {
  const boxes = buildPlan(tree()[0], [machine(1, 3), machine(2, 3)]);
  const by = (key) => boxes.find((b) => b.key === key);
  it("has a box for every node and resource, nested inside its parent", () => {
    expect(boxes.map((b) => b.key).sort()).toEqual(["node:1", "node:2", "node:3", "node:4", "resource:1", "resource:2"]);
    const cell = by("node:3");
    const hall = by("node:2");
    expect(cell.x).toBeGreaterThanOrEqual(hall.x);
    expect(cell.x + cell.w).toBeLessThanOrEqual(hall.x + hall.w);
    expect(cell.y + cell.d).toBeLessThanOrEqual(hall.y + hall.d);
  });
  it("stands each level on the one below and each machine on its cell", () => {
    expect(by("node:2").z).toBe(by("node:1").h);
    expect(by("node:3").z).toBe(by("node:2").z + by("node:2").h);
    expect(by("resource:1").z).toBe(by("node:3").z + by("node:3").h);
  });
  it("uses a saved layout where there is one, and flows the rest without overlap", () => {
    const paint = by("node:4");
    expect([paint.x, paint.y, paint.w, paint.d]).toEqual([40, 0, 20, 20]);
    const [a, b] = [by("resource:1"), by("resource:2")];
    const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.d <= b.y || b.y + b.d <= a.y;
    expect(apart).toBe(true);
  });
  it("places a resource where its own layout says, relative to its node", () => {
    const placed = buildPlan(tree()[0], [machine(1, 3, { metadata: { layout: { x: 1, y: 2, w: 4, d: 3, h: 5 } } })]);
    const cell = placed.find((b) => b.key === "node:3");
    const m = placed.find((b) => b.key === "resource:1");
    expect([m.x - cell.x, m.y - cell.y, m.w, m.d, m.h]).toEqual([1, 2, 4, 3, 5]);
  });
  it("is empty without a node", () => {
    expect(buildPlan(null, [])).toEqual([]);
    expect(viewBoxOf([])).toBe("0 0 100 60");
  });
});

describe("the isometric projection", () => {
  it("moves right and down with x, left and down with y, and up with height", () => {
    const [x0, y0] = project(0, 0, 0);
    const [x1, y1] = project(10, 0, 0);
    const [x2, y2] = project(0, 10, 0);
    const [, y3] = project(0, 0, 5);
    expect(x1).toBeGreaterThan(x0);
    expect(y1).toBeGreaterThan(y0);
    expect(x2).toBeLessThan(x0);
    expect(y2).toBeGreaterThan(y0);
    expect(y3).toBeLessThan(y0);
  });
  it("gives three faces per box and a viewBox that holds them all", () => {
    const [root] = buildPlan(tree()[0], []);
    const faces = boxFaces(root);
    expect(Object.keys(faces)).toEqual(["left", "right", "top"]);
    expect(faces.top).toHaveLength(4);
    const [vx, vy, vw, vh] = viewBoxOf([root]).split(" ").map(Number);
    for (const face of Object.values(faces)) for (const [x, y] of face) expect(x >= vx && x <= vx + vw && y >= vy && y <= vy + vh).toBe(true);
  });
  it("paints lower floors first, then further boxes before nearer ones", () => {
    const order = paintOrder(buildPlan(tree()[0], [machine(1, 3)])).map((b) => b.key);
    expect(order[0]).toBe("node:1");
    expect(order.indexOf("node:3")).toBeLessThan(order.indexOf("resource:1"));
  });
});

describe("clicks, summary and KPIs", () => {
  it("a click on a resource means its node", () => {
    expect(nodeOfBox({ kind: "node", id: 3 })).toBe(3);
    expect(nodeOfBox({ kind: "resource", id: 9, nodeId: 3 })).toBe(3);
  });
  it("counts machines by status", () => {
    expect(summarise([machine(1, 3), machine(2, 3, { status: "MAINTENANCE" }), { resource_type: "TOOL" }])).toEqual({ machines: 2, active: 1, other: 1 });
  });
  it("keeps only the analytics lines of the node's machines", () => {
    const analytics = { groups: [{ key: "M1", oee: 0.5 }, { key: "OTHER", oee: 0.9 }] };
    expect(kpiLines(analytics, [machine(1, 3)]).map((g) => g.key)).toEqual(["M1"]);
    expect(kpiLines(null, [])).toEqual([]);
  });
});
