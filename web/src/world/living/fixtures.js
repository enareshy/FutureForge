// A small plant shaped like the sample company, for the tests of the living factory: eight work centres with a machine each, a stores area with racks,
// a goods-in dock and a break table. Built through the same buildPlan as the screen, so the tests see what the screen sees.
import { buildPlan } from "../../factory/model.js";

const centres = ["SAW", "LATHE1", "LATHE2", "MC", "WELD", "PAINT", "ASSY", "TEST"];
const names = { SAW: "Band saw", LATHE1: "CNC lathe 1", LATHE2: "CNC lathe 2", MC: "Machining centre", WELD: "Welding bay", PAINT: "Paint booth", ASSY: "Assembly bench", TEST: "Test rig" };

export function samplePlant() {
  let id = 1;
  const tree = { id: id++, node_type: "SITE", code: "MAIN", name: "Main plant", status: "ACTIVE", metadata: {}, children: [] };
  const hall = { id: id++, node_type: "AREA", code: "HALL", name: "Production hall", status: "ACTIVE", metadata: {}, children: [] };
  const stores = { id: id++, node_type: "AREA", code: "STORES", name: "Stores", status: "ACTIVE", metadata: { layout: { x: 2, y: 26, w: 58, d: 12 } }, children: [] };
  tree.children.push(hall, stores);
  const resources = [];
  for (const c of centres) {
    const cell = { id: id++, node_type: "CELL", code: c, name: names[c], status: "ACTIVE", metadata: {}, children: [] };
    hall.children.push(cell);
    resources.push({ id: id++, code: `M-${c}`, name: names[c], resource_type: "MACHINE", status: "ACTIVE", node_id: cell.id, metadata: {} });
  }
  const fixture = (code, name, model, zone, x, y, w, d) => resources.push({ id: id++, code, name, resource_type: "FIXTURE", status: "ACTIVE", node_id: stores.id, metadata: { layout: { x, y, w, d, h: 2.4, model, ...(zone ? { zone } : {}) } } });
  fixture("RACK-A", "Rack A", "rack", "storage", 2, 2, 6, 1.2);
  fixture("RACK-B", "Rack B", "rack", "storage", 12, 2, 6, 1.2);
  fixture("RACK-C", "Rack C", "rack", "storage", 22, 2, 6, 1.2);
  fixture("DOCK", "Goods in", "conveyor", "goods_in", 34, 2, 6, 1.5);
  fixture("BREAK", "Break area", "assembly", "break", 44, 2, 3, 1.5);
  const boxes = buildPlan(tree, resources);
  const nodes = boxes.filter((b) => b.kind === "node");
  const items = boxes
    .filter((b) => b.kind === "resource" && (b.type === "MACHINE" || b.placed))
    .map((b) => ({ key: b.key, id: b.id, isMachine: b.type === "MACHINE", model: b.saved || "cnc_mill", zone: b.zone || null, code: b.code, name: b.label, x: b.x, y: b.y, w: b.w, d: b.d, h: b.h, r: b.r || 0, nodeId: b.nodeId, z: b.z }));
  return { tree, resources, boxes, nodes, items, bounds: { x: nodes[0].x, y: nodes[0].y, w: nodes[0].w, d: nodes[0].d } };
}
