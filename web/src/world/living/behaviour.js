// What each person does on screen, from their task as the server worked it out from real data (D9). No randomness: the same data gives the same plan.
// A plan is an ordered list of waypoints; the last one is where the person stays, with the action they show there.
import { stationPoint, nearestRack } from "./stations.js";

const at = (point, action, extra = {}) => ({ point, action, ...extra });

/**
 * @param person  { role, task: { kind, machine_id } } from /world/living
 * @param places  { byResource: Map(resource id -> machine item), racks, goodsIn, breakArea } (see placesOf)
 * @param here    where the person is now (for "stay put")
 * @returns { waypoints: [{ point, action, carry? }], label }
 */
export function planFor(person, places, here) {
  const task = person.task || { kind: "idle" };
  const machine = task.machine_id != null ? places.byResource.get(task.machine_id) : null;
  const home = places.breakArea ? stationPoint(places.breakArea) : here;
  const dock = places.goodsIn ? stationPoint(places.goodsIn) : home;
  const forklift = person.role === "forklift";

  if ((task.kind === "work" || task.kind === "ready") && machine) {
    return { waypoints: [at(stationPoint(machine), task.kind === "work" ? "work" : "idle")], label: task.kind };
  }
  if (task.kind === "fetch" && machine) {
    const rack = nearestRack(places.racks, stationPoint(machine));
    const waypoints = [];
    if (rack) waypoints.push(at(stationPoint(rack), "idle", { dwell: 2 }));
    waypoints.push(at(stationPoint(machine), "work", { carry: Boolean(rack) }));
    return { waypoints, label: "fetch" };
  }
  if (task.kind === "haul" && forklift) {
    const rack = nearestRack(places.racks, dock);
    const waypoints = [at(dock, "idle", { dwell: 1.5 })];
    if (rack) waypoints.push(at(stationPoint(rack), "idle", { dwell: 1.5, carry: true }));
    waypoints.push(at(dock, "idle"));
    return { waypoints, label: "haul" };
  }
  if (forklift) return { waypoints: [at(dock, "idle")], label: "park" };
  return { waypoints: [at(home, "idle")], label: task.kind === "break" ? "break" : "wait" };
}
