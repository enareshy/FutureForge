import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { CharacterPool, PERSON_HEIGHT } from "./characters.js";
import { clipFor, clips } from "./animationMap.js";
import { badgeOf, STATES } from "../worldModel.js";
import { STATE_COLORS } from "./liveModel.js";
import { runningConveyors } from "../../factory3d/liveOverlays.jsx";

// A stand-in for a rigged character: a small skinned-looking scene 2 units tall (the pool scales it to a person's height).
function fakeCharacter() {
  const scene = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 2, 0.3).translate(0, 1, 0), new THREE.MeshStandardMaterial());
  scene.add(mesh);
  return { scene, scale: CharacterPool.scaleOf(scene) };
}
const clip = (name) => new THREE.AnimationClip(name, 1, [new THREE.NumberKeyframeTrack(".position[x]", [0, 1], [0, 0])]);
const library = Object.values({ ...clips, m: "Fixing_Kneeling", i: "Idle_Torch_Loop" }).map(clip);
const camera = () => { const c = new THREE.PerspectiveCamera(50, 1.5, 0.1, 500); c.position.set(0, 20, 30); c.lookAt(0, 0, 0); c.updateMatrixWorld(); return c; };
const person = (id, x, z, action = "walk", role = "operator") => ({ id, person: { id, role, name: `P${id}` }, x, z, heading: 0, action });

describe("which clip a person plays", () => {
  it("maps every action to one clip, in one place, with role variants", () => {
    expect(clipFor("operator", "walk")).toBe("Walk_Loop");
    expect(clipFor("operator", "work")).toBe("Interact");
    expect(clipFor("operator", "carry")).toBe("Push_Loop");
    expect(clipFor("operator", "idle")).toBe("Idle_Loop");
    expect(clipFor("maintenance", "work")).toBe("Fixing_Kneeling");
    expect(clipFor("inspector", "work")).toBe("Idle_Torch_Loop");
    expect(clipFor("forklift", "nonsense")).toBe("Idle_Loop");
  });
});

describe("the character pool", () => {
  it("scales a character to a person's height", () => {
    const c = fakeCharacter();
    expect(c.scale).toBeCloseTo(PERSON_HEIGHT / 2);
  });

  it("gives its characters to the nearest people, plays their clips, and lets go of people who left", () => {
    const pool = new CharacterPool([fakeCharacter(), fakeCharacter()], library, 2);
    const cam = camera();
    const drawn = pool.update([person(1, 0, 0, "work"), person(2, 2, 0, "walk"), person(3, 4, 0, "idle")], 0.1, cam);
    expect([...drawn]).toEqual([1, 2]); // the caller draws person 3 as a simple shape
    const slots = pool.slots.filter((s) => s.person);
    expect(slots.map((s) => s.clip).sort()).toEqual(["Interact", "Walk_Loop"]);
    expect(slots.every((s) => s.root.visible)).toBe(true);
    // person 1 stops working and walks: the same character changes clip; person 2 left: its character is free again
    const again = pool.update([person(1, 0, 0, "walk")], 0.1, cam);
    expect([...again]).toEqual([1]);
    expect(pool.slots.filter((s) => s.person).map((s) => s.clip)).toEqual(["Walk_Loop"]);
    expect(pool.slots.filter((s) => s.root.visible)).toHaveLength(1);
    expect(pool.personOf(pool.slots.find((s) => s.person).root.children[0])).toMatchObject({ id: 1 });
  });

  it("animates only the people on screen", () => {
    const pool = new CharacterPool([fakeCharacter()], library, 2);
    const cam = camera();
    const spies = pool.slots.map((s) => vi.spyOn(s.mixer, "update"));
    pool.update([person(1, 0, 0), person(2, 0, -500)], 0.1, cam); // the second is far behind the camera's view
    const used = pool.slots.map((s, i) => ({ id: s.person?.id, updated: spies[i].mock.calls.length }));
    expect(used.find((u) => u.id === 1).updated).toBe(1);
    expect(used.find((u) => u.id === 2).updated).toBe(0);
  });
});

describe("live state on the layout", () => {
  it("a machine that is down is red, idle amber, running green", () => {
    expect(STATE_COLORS.down).toBe("#e5484d");
    expect(badgeOf({ state: "down" }).color).toBe(STATE_COLORS.down);
    expect(STATES.idle.color).toBe("#f2a516");
    expect(STATES.running.color).toBe("#22b35e");
  });

  it("a conveyor line runs while a running machine stands next to any of its pieces, and stops with it", () => {
    const objects = [
      { key: "m", type: "machine", x: 2, y: 2, w: 2, d: 2 },
      { key: "c1", type: "conveyor", x: 6, y: 2, w: 4, d: 1, ports: [{ id: "out", to: { key: "c2", port: "in" } }] },
      { key: "c2", type: "conveyor", x: 10, y: 2, w: 4, d: 1, ports: [{ id: "in", to: { key: "c1", port: "out" } }] },
      { key: "far", type: "conveyor", x: 40, y: 30, w: 4, d: 1 },
    ];
    expect([...runningConveyors(objects, () => "running")].sort()).toEqual(["c1", "c2"]);
    expect(runningConveyors(objects, () => "down").size).toBe(0);
  });
});
