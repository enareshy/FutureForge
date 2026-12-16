import { describe, expect, it, vi } from "vitest";
import { nodeAt, saveDraft, tryMove, tryPlace } from "./builderLogic.js";
import { buildPlan } from "../factory/model.js";
import { itemsFromBoxes } from "./layoutStore.js";
import { modelOf } from "./kit.js";

const tree = { id: 1, code: "HALL", name: "Hall", node_type: "FLOOR", status: "ACTIVE", children: [{ id: 2, code: "C1", name: "Cell 1", node_type: "CELL", status: "ACTIVE", metadata: { layout: { x: 2, y: 2, w: 12, d: 8 } }, children: [] }] };
const lathe = { id: 10, code: "LATHE-1", name: "Lathe 1", resource_type: "MACHINE", status: "ACTIVE", node_id: 2, metadata: { layout: { x: 1, y: 1, w: 3, d: 2, h: 2, model: "lathe" } } };
const plan = () => {
  const boxes = buildPlan(tree, [lathe]);
  return { boxes, items: itemsFromBoxes(boxes, modelOf) };
};

describe("quick builder", () => {
  it("links a drop to the work centre under it", () => {
    const { boxes } = plan();
    expect(nodeAt(boxes, { x: 5, y: 5 }).code).toBe("C1");
    expect(nodeAt(boxes, { x: 0.5, y: 0.5 }).code).toBe("HALL");
  });
  it("places a machine on a free cell and refuses a second one on the same cell", () => {
    const { boxes, items } = plan();
    const taken = items[0];
    const onTop = tryPlace(boxes, items, "mill", { x: taken.x + 1, y: taken.y + 1 }, 1);
    expect(onTop.check.ok).toBe(false);
    expect(onTop.check.reason).toMatch(/Lathe 1/);
    const free = tryPlace(boxes, items, "mill", { x: 10, y: 7 }, 1);
    expect(free.check.ok).toBe(true);
    expect(free.item).toMatchObject({ isNew: true, model: "mill", nodeId: 2 });
    expect(Number.isInteger(free.item.x) && Number.isInteger(free.item.y)).toBe(true);
  });
  it("refuses a drop outside every hall", () => {
    const { boxes, items } = plan();
    expect(tryPlace(boxes, items, "saw", { x: 500, y: 500 }, 1).check.ok).toBe(false);
  });
  it("lets a machine be moved, but not onto another", () => {
    const { boxes, items } = plan();
    const second = tryPlace(boxes, items, "mill", { x: 10, y: 7 }, 1).item;
    const all = [...items, second];
    expect(tryMove(boxes, all, second, { x: 8, y: 5 }).check.ok).toBe(true);
    expect(tryMove(boxes, all, second, { x: items[0].x + 1, y: items[0].y + 1 }).check.ok).toBe(false);
  });
  it("saves new machines as resources and moved ones with their other metadata kept", async () => {
    const { boxes, items } = plan();
    const fresh = tryPlace(boxes, items, "weld", { x: 10, y: 7 }, 1).item;
    const moved = { ...items[0], x: 5, y: 4 };
    const api = { createResource: vi.fn().mockResolvedValue({ id: 99 }), updateResource: vi.fn().mockResolvedValue({}) };
    const out = await saveDraft(api, [fresh, moved], { resources: [{ ...lathe, metadata: { ...lathe.metadata, note: "keep" } }], existingCodes: ["LATHE-1"] });
    expect(out.failed).toEqual([]);
    expect(api.createResource).toHaveBeenCalledWith(expect.objectContaining({ resource_type: "MACHINE", node_id: 2, name: "Weld cell 1", code: "WELD-CELL-1", metadata: { layout: expect.objectContaining({ model: "weld", r: 0 }) } }));
    expect(api.updateResource).toHaveBeenCalledWith(10, expect.objectContaining({ metadata: expect.objectContaining({ note: "keep" }) }));
  });
  it("reports a machine that could not be saved and still saves the rest", async () => {
    const { boxes, items } = plan();
    const a = tryPlace(boxes, items, "weld", { x: 10, y: 7 }, 1).item;
    const b = tryPlace(boxes, [...items, a], "saw", { x: 6, y: 7 }, 2).item;
    const api = { createResource: vi.fn().mockRejectedValueOnce(new Error("The code is taken")).mockResolvedValue({}), updateResource: vi.fn() };
    const out = await saveDraft(api, [a, b]);
    expect(out.failed).toHaveLength(1);
    expect(out.failed[0].message).toBe("The code is taken");
    expect(out.saved).toHaveLength(1);
  });
});
