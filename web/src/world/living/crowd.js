// The people on the floor (D9): each person on shift is a Recast crowd agent, so they go round machines, racks and each other.
// Positions live only here, in the browser's memory, for drawing the next frame: nothing is sent to the server or kept, so no one's movements are recorded.
import { Crowd } from "@recast-navigation/core";
import { nearestWalkable } from "./navmesh.js";
import { planFor } from "./behaviour.js";

const ARRIVED = 0.7; // metres from a waypoint that counts as being there
const WALK_SPEED = { operator: 1.4, inspector: 1.4, maintenance: 1.5, forklift: 2.6 };

export class LivingCrowd {
  /** @param navigation { navMesh, query }  @param options { maxPeople } */
  constructor(navigation, { maxPeople = 80 } = {}) {
    this.query = navigation.query;
    this.crowd = new Crowd(navigation.navMesh, { maxAgents: maxPeople, maxAgentRadius: 0.5 });
    this.people = new Map(); // person id -> { agent, person, plan, step, dwellLeft, action, carrying }
    this.delivered = []; // pallets/material put down since the last call to takeDelivered()
  }

  /** Brings the agents in line with the people on shift and what each is doing now. `places` as in planFor; `spawn` is where newcomers appear. */
  sync(people, places, spawn) {
    const ids = new Set(people.map((p) => p.id));
    for (const [id, s] of this.people) {
      if (!ids.has(id)) {
        this.crowd.removeAgent(s.agent);
        this.people.delete(id);
      }
    }
    for (const person of people) {
      let s = this.people.get(person.id);
      const planned = planFor(person, places, spawn);
      if (!s) {
        const start = nearestWalkable(this.query, spawn) || spawn;
        const agent = this.crowd.addAgent({ x: start.x, y: 0, z: start.z }, { radius: 0.35, height: 1.7, maxAcceleration: 6, maxSpeed: WALK_SPEED[person.role] ?? 1.4, collisionQueryRange: 2.5, pathOptimizationRange: 6, separationWeight: 2 });
        s = { agent, person, plan: null, planKey: "", step: 0, dwellLeft: 0, action: "idle", carrying: false };
        this.people.set(person.id, s);
      }
      s.person = person;
      const key = `${person.task?.cycle ?? 0}:` + JSON.stringify(planned.waypoints.map((w) => [Math.round(w.point.x * 10), Math.round(w.point.z * 10), w.action, Boolean(w.carry)]));
      if (key !== s.planKey) {
        s.plan = planned;
        s.planKey = key;
        s.step = 0;
        s.dwellLeft = 0;
        this.#go(s);
      }
    }
  }

  #go(s) {
    const w = s.plan.waypoints[s.step];
    if (!w) return;
    const target = nearestWalkable(this.query, w.point) || w.point;
    s.agent.requestMoveTarget({ x: target.x, y: 0, z: target.z });
    s.carrying = Boolean(w.carry); // a waypoint with `carry` is reached carrying something, and what is carried is put down there
    s.dwelt = false;
  }

  /** Moves everyone on by `dt` seconds. */
  update(dt) {
    this.crowd.update(Math.min(dt, 0.1));
    for (const s of this.people.values()) {
      const w = s.plan?.waypoints[s.step];
      if (!w) continue;
      const p = s.agent.position();
      const v = s.agent.velocity();
      const target = nearestWalkable(this.query, w.point) || w.point;
      const near = Math.hypot(p.x - target.x, p.z - target.z) < ARRIVED;
      if (!(near && Math.hypot(v.x, v.z) < 0.4)) {
        s.action = s.carrying ? "carry" : "walk";
        continue;
      }
      s.action = w.action;
      if (w.dwell && !s.dwelt) { s.dwelt = true; s.dwellLeft = w.dwell; }
      if (s.dwellLeft > 0) { s.dwellLeft -= dt; continue; }
      if (w.carry && s.carrying) {
        this.delivered.push({ person: s.person.id, role: s.person.role, at: { x: p.x, z: p.z } });
        s.carrying = false;
      }
      if (s.step < s.plan.waypoints.length - 1) {
        s.step += 1;
        this.#go(s);
      }
    }
  }

  takeDelivered() {
    const out = this.delivered;
    this.delivered = [];
    return out;
  }

  /** Where everyone is, for drawing: { id, person, x, z, heading, action, carrying }. */
  snapshot() {
    const out = [];
    for (const [id, s] of this.people) {
      const p = s.agent.position();
      const v = s.agent.velocity();
      s.heading = Math.hypot(v.x, v.z) > 0.15 ? Math.atan2(v.x, v.z) : s.heading ?? 0;
      out.push({ id, person: s.person, x: p.x, z: p.z, heading: s.heading, action: s.action, carrying: s.carrying });
    }
    return out;
  }

  destroy() {
    this.crowd.destroy();
    this.people.clear();
  }
}
