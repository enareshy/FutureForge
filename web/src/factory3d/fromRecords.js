// The factory as layout objects when what we hold is the older box form: the places the living factory and the simulation read (corner-placed boxes in
// quarter turns), whether they come from a published layout or, for a customer that has not drawn one yet, from the places saved on its factory records.
// Used to draw a simulation's replay (its layout may hold what-if moves) and the Live view of a factory with no published layout.
import { buildPlan } from "../factory/model.js";

// the models of the first plant world (before D8) and the library parts that replace them
const OLD_MODEL = { lathe: "lathe", mill: "cnc_mill", saw: "saw", weld: "weld_cell", paint: "paint_booth", rack: "rack", conveyor: "conveyor_straight", assembly: "assembly_table", test: "test_bench" };
const BY_ZONE = { goods_in: "dock_in", goods_out: "dock_out", break: "break_area", storage: "rack" };
const GUESS = [[/lathe|turn/i, "lathe"], [/mill|machining|cnc|\bmc\b/i, "cnc_mill"], [/saw|cut/i, "saw"], [/weld/i, "weld_cell"], [/paint|coat/i, "paint_booth"], [/press/i, "press"], [/test|inspect/i, "test_bench"], [/assembl|bench/i, "assembly_table"], [/pack/i, "packing_table"], [/rack|shelf|store/i, "rack"], [/conveyor|belt/i, "conveyor_straight"]];

/** The library part an item is drawn with. */
export function partOf(item, lookup) {
  if (lookup(item.model)) return item.model;
  if (item.zone && BY_ZONE[item.zone] && lookup(BY_ZONE[item.zone])) return BY_ZONE[item.zone];
  if (OLD_MODEL[item.model]) return OLD_MODEL[item.model];
  const text = `${item.name || ""} ${item.code || ""}`;
  return GUESS.find(([re]) => re.test(text))?.[1] ?? "cnc_mill";
}

/** Box-form items (corner x, y; quarter turn r; unturned w, d) as layout objects (centre x, y). The resource id travels along. */
export function objectsFromItems(items, lookup) {
  return (items || []).map((i) => {
    const item = partOf(i, lookup);
    const def = lookup(item);
    const turned = i.r === 90 || i.r === 270;
    const fw = turned ? i.d : i.w, fd = turned ? i.w : i.d;
    return {
      key: i.layoutKey || String(i.key || i.code), type: def?.type ?? "machine", item, name: i.name || i.code || "", x: i.x + fw / 2, y: i.y + fd / 2, r: i.r || 0,
      w: i.w, d: i.d, h: def?.type === "area" || def?.type === "dock" ? def.size.h : i.h, ...(i.id ? { resource_id: i.id } : {}), ...(i.nodeId ? { work_centre_id: i.nodeId } : {}),
    };
  });
}

/**
 * The factory drawn from its records (no published layout yet): every machine where its saved place says, or laid out automatically, on a floor the size
 * of the first site. Returns { floor, objects, items, bounds } with positions moved so the floor starts at 0, 0.
 */
export function layoutFromRecords(tree, resources, lookup) {
  const root = (tree || [])[0];
  if (!root) return null;
  const boxes = buildPlan(root, (resources || []).filter((r) => r.resource_type !== "OPERATOR"));
  const site = boxes[0];
  const items = boxes
    .filter((b) => b.kind === "resource" && (b.type === "MACHINE" || b.placed))
    .map((b) => ({ key: b.key, id: b.id, code: b.code, name: b.label, model: b.saved || "", zone: b.zone, isMachine: b.type === "MACHINE", kind: b.type === "MACHINE" ? "machine" : "fixture", x: b.x - site.x, y: b.y - site.y, z: 0, w: b.w, d: b.d, h: b.h, r: b.r || 0, nodeId: b.nodeId }));
  return { floor: { w: site.w, d: site.d }, items, bounds: { x: 0, y: 0, w: site.w, d: site.d }, objects: objectsFromItems(items, lookup) };
}
