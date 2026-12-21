"""The discrete-event model of the factory (SimPy).

Time is in minutes from the start of the run. Everything that happens is appended to one event log (``Sim.events``) as
``[time, kind, object, person, order, detail]``; the KPIs are computed from that log alone (kpis.py), so the log is the single truth.

Resources: machines (set-up, run, breakdowns, scrap, an output buffer), operators (skills, shifts, breaks, walking), forklifts and conveyors (moving
batches between stations), racks (capacity). Orders are split into batches; each batch walks through its route one operation at a time.
"""

from __future__ import annotations

import bisect
import random
from dataclasses import dataclass, field

import simpy

MIN_SEGMENT = 1.0  # an operator is only sent to a machine when at least this many minutes of the shift are left after walking
INF = float("inf")


class Cancelled(Exception):
    """The run was cancelled by the caller."""


class Calendar:
    """Sorted, merged ``[start, end)`` windows in minutes."""

    def __init__(self, windows):
        merged: list[list[float]] = []
        for s, e in sorted((float(a), float(b)) for a, b in windows if float(b) > float(a)):
            if merged and s <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], e)
            else:
                merged.append([s, e])
        self.w = merged
        self.starts = [w[0] for w in merged]

    def open_end(self, t: float):
        """The end of the window that contains ``t``, or None when closed at ``t``."""
        i = bisect.bisect_right(self.starts, t + 1e-9) - 1
        if i >= 0 and self.w[i][0] - 1e-9 <= t < self.w[i][1] - 1e-9:
            return self.w[i][1]
        return None

    def next_start(self, t: float):
        i = bisect.bisect_right(self.starts, t + 1e-9)
        return self.w[i][0] if i < len(self.w) else None

    def boundaries(self):
        return sorted({x for w in self.w for x in w})

    def minus(self, cuts):
        out = []
        for s, e in self.w:
            parts = [[s, e]]
            for cs, ce in sorted(cuts):
                nxt = []
                for ps, pe in parts:
                    if ce <= ps or cs >= pe:
                        nxt.append([ps, pe])
                        continue
                    if cs > ps:
                        nxt.append([ps, cs])
                    if ce < pe:
                        nxt.append([ce, pe])
                parts = nxt
            out.extend(parts)
        return Calendar(out)


@dataclass
class Machine:
    code: str
    wc: str
    station: str
    mtbf: float | None
    mttr: float
    scrap: float
    speed: float
    buffer: int
    rng: random.Random
    queue: list = field(default_factory=list)
    job: object = None
    state: str = ""
    down_until: float = 0.0
    fail_in: float = INF
    last_group: str | None = None
    buf_used: int = 0
    slot: simpy.Event | None = None
    unmanned_since: float | None = None


@dataclass
class Operator:
    code: str
    skills: set
    slots: Calendar
    breaks: list
    at: str
    state: str = ""
    busy: bool = False
    walked: float = 0.0


@dataclass
class Forklift:
    code: str
    speed: float
    at: str


@dataclass
class Job:
    jid: int
    order: Order
    batch: int
    qty: float
    op: dict
    prio: tuple
    done: simpy.Event
    group: str
    at: str = ""
    src_machine: Machine | None = None
    joined: float = 0.0
    home: Machine | None = None


@dataclass
class Order:
    number: str
    item: str
    qty: float
    due: float
    release: float
    priority: int
    batch_size: float
    material_at: float
    pallets: int
    route: list
    seq: int = 0
    rank: int = 1
    stored: simpy.Event | None = None
    rack: str | None = None
    batches_left: int = 0
    scrap: float = 0.0
    released_at: float = 0.0
    freed_material: bool = False


class Sim:
    def __init__(self, snap: dict):
        self.snap = snap
        self.end = float(snap["days"]) * 1440.0
        self.env = simpy.Environment()
        self.events: list = []
        self.seed = snap.get("seed", 1)
        self.walk_speed = float(snap.get("walk_speed_mps", 1.2)) * 60.0  # metres per minute
        self.dist = snap.get("distances", {})
        self.stations = snap.get("stations", {})
        self._jid = 0
        self._cancel = False
        self.cal = {wc["code"]: Calendar(wc["windows"]) for wc in snap["work_centres"]}
        self.sig = {code: self.env.event() for code in self.cal}
        self.machines = {
            m["code"]: Machine(
                m["code"], m["wc"], m["code"], m.get("mtbf_min") or None, float(m.get("mttr_min") or 60.0), float(m.get("scrap_rate") or 0.0),
                float(m.get("speed") or 1.0), int(m.get("buffer") or 4), random.Random(f"{self.seed}:machine:{m['code']}")
            )
            for m in snap["machines"]
        }
        self.by_wc: dict[str, list[Machine]] = {}
        for m in sorted(self.machines.values(), key=lambda x: x.code):
            self.by_wc.setdefault(m.wc, []).append(m)
        racks = [(code, int(s.get("capacity") or 20)) for code, s in sorted(self.stations.items()) if s.get("kind") == "rack"]
        self.rack_free = {code: cap for code, cap in racks}
        self.dock = next((c for c, s in sorted(self.stations.items()) if s.get("kind") == "dock"), None)
        self.break_area = next((c for c, s in sorted(self.stations.items()) if s.get("kind") == "break"), None)
        start_at = self.dock or self.break_area or (min(self.machines) if self.machines else "")
        self.operators = {}
        for o in snap["operators"]:
            slots = Calendar(o["windows"]).minus(o.get("breaks", []))
            self.operators[o["code"]] = Operator(o["code"], set(o.get("skills") or []), slots, [tuple(b) for b in o.get("breaks", [])], start_at)
        fks = snap.get("forklifts") or [{"code": "FORKLIFT-1", "speed_mps": 1.5}]
        self.forklifts = simpy.Store(self.env)
        for f in fks:
            self.forklifts.put(Forklift(f["code"], float(f.get("speed_mps", 1.5)) * 60.0, start_at))
        self.links = {}
        for c in snap.get("conveyors", []):
            res = simpy.Resource(self.env, capacity=int(c.get("capacity") or 5))
            # speed in metres a minute, the batches it holds at once, and its own length (the layout's conveyor line) when given
            link = (float(c.get("speed_mps", 0.5)) * 60.0, res, float(c.get("metres") or 0))
            self.links[(c["from"], c["to"])] = link
            self.links[(c["to"], c["from"])] = link
        self.waiting_ops: list = []
        self.req_seq = 0
        self.orders = []
        for i, o in enumerate(sorted(snap["orders"], key=lambda x: (x.get("due_min", 0), x["number"]))):
            self.orders.append(
                Order(o["number"], o.get("item") or o["number"], float(o["qty"]), float(o.get("due_min", self.end)), float(o.get("release_min", 0)), int(o.get("priority", 3)),
                      float(o.get("batch_size") or o["qty"]), float(o.get("material_min", 0)), int(o.get("pallets") or 1), o["route"], seq=i, rank=0 if o.get("first") else 1)
            )

    # ---------------------------------------------------------------- the log

    def log(self, kind, obj="", person="", order="", detail=None):
        self.events.append([round(self.env.now, 3), kind, obj, person, order, detail])

    def set_machine(self, m: Machine, state: str):
        if m.state != state:
            m.state = state
            self.log("machine_state", m.code, "", "", state)

    def set_operator(self, op: Operator, state: str):
        if op.state != state:
            op.state = state
            self.log("operator_state", op.at, op.code, "", state)

    def distance(self, a: str, b: str) -> float:
        if a == b:
            return 0.0
        d = self.dist.get(a, {}).get(b)
        if d is None:
            d = self.dist.get(b, {}).get(a)
        if d is None:
            raise ValueError(f"no walking path between {a} and {b}")
        return float(d)

    def wake(self, wc: str):
        ev = self.sig[wc]
        self.sig[wc] = self.env.event()
        ev.succeed()

    # ---------------------------------------------------------------- operators

    def op_free_state(self, op: Operator, t: float) -> str:
        if any(s <= t < e for s, e in op.breaks):
            return "break"
        return "idle" if op.slots.open_end(t) is not None else "off"

    def refresh_operator(self, op: Operator):
        if op.busy:
            return
        st = self.op_free_state(op, self.env.now)
        if st == "break" and self.break_area and op.at != self.break_area:
            self.env.process(self.go_to_break(op))
            return
        self.set_operator(op, st)
        if st == "idle":
            self.dispatch()

    def go_to_break(self, op: Operator):
        op.busy = True
        yield from self.walk(op, self.break_area)
        op.busy = False
        self.refresh_operator(op)

    def walk(self, op: Operator, dest: str):
        metres = self.distance(op.at, dest)
        if metres <= 0:
            op.at = dest
            return
        dur = metres / self.walk_speed
        self.set_operator(op, "walking")
        self.log("walk", dest, op.code, "", {"from": op.at, "to": dest, "m": round(metres, 2), "dur": round(dur, 3)})
        op.walked += metres
        yield self.env.timeout(dur)
        op.at = dest

    def request_operator(self, m: Machine, prio) -> simpy.Event:
        ev = self.env.event()
        self.req_seq += 1
        self.waiting_ops.append((prio, self.req_seq, m, ev))
        self.dispatch()
        return ev

    def dispatch(self):
        """Give each waiting machine the nearest free operator who is on shift, has the skill, and has time left to walk and work."""
        if not self.waiting_ops:
            return
        now = self.env.now
        self.waiting_ops.sort(key=lambda r: (r[0], r[1]))
        keep = []
        for prio, seq, m, ev in self.waiting_ops:
            best = None
            for op in self.operators.values():
                if op.busy or (op.skills and m.wc not in op.skills):
                    continue
                end = op.slots.open_end(now)
                if end is None:
                    continue
                walk = self.distance(op.at, m.station) / self.walk_speed
                if end - now < walk + MIN_SEGMENT:
                    continue
                key = (walk, op.code)
                if best is None or key < best[0]:
                    best = (key, op)
            if best is None:
                keep.append((prio, seq, m, ev))
                continue
            best[1].busy = True
            ev.succeed(best[1])
        self.waiting_ops = keep

    def release_operator(self, op: Operator):
        op.busy = False
        self.refresh_operator(op)
        self.dispatch()

    # ---------------------------------------------------------------- moving things

    def storage_for(self, near: str):
        racks = [c for c, free in self.rack_free.items() if free > 0]
        if not racks:
            return None
        return min(racks, key=lambda r: (self.distance(near, r), r))

    def transport(self, order: Order, src: str, dst: str, why: str):
        """Carry a batch from one station to another by conveyor if the two are linked, else by forklift."""
        if src == dst:
            return
        link = self.links.get((src, dst))
        if link:
            speed, res, length = link
            with res.request() as rq:
                yield rq
                metres = length if length > 0 else self.distance(src, dst)
                dur = metres / speed
                self.log("haul", dst, "CONVEYOR", order.number, {"from": src, "to": dst, "m": round(metres, 2), "dur": round(dur, 3), "loaded": True, "why": why, "conveyor": True})
                yield self.env.timeout(dur)
            return
        fk = yield self.forklifts.get()
        try:
            if fk.at != src:
                metres = self.distance(fk.at, src)
                dur = metres / fk.speed
                self.log("haul", src, fk.code, order.number, {"from": fk.at, "to": src, "m": round(metres, 2), "dur": round(dur, 3), "loaded": False, "why": why})
                yield self.env.timeout(dur)
                fk.at = src
            metres = self.distance(src, dst)
            dur = metres / fk.speed
            self.log("haul", dst, fk.code, order.number, {"from": src, "to": dst, "m": round(metres, 2), "dur": round(dur, 3), "loaded": True, "why": why})
            yield self.env.timeout(dur)
            fk.at = dst
        finally:
            self.forklifts.put(fk)

    # ---------------------------------------------------------------- orders

    def order_proc(self, o: Order):
        env = self.env
        yield env.timeout(max(0.0, o.release - env.now))
        o.released_at = env.now
        o.stored = env.event()
        self.log("order_released", "", "", o.number, {"qty": o.qty, "due": o.due, "ops": len(o.route)})
        n_batches = max(1, int(-(-o.qty // max(o.batch_size, 1e-9))))
        o.batches_left = n_batches
        for b in range(n_batches):
            qty = min(o.batch_size, o.qty - b * o.batch_size)
            env.process(self.batch_proc(o, b, qty))
        # material: pallets arrive at goods-in on the purchase order's date and are carried to a rack
        if o.material_at > env.now + 1e-9:
            yield env.timeout(o.material_at - env.now)
            if self.dock:
                self.log("material_arrived", self.dock, "", o.number, {"pallets": o.pallets})
        first = o.route[0]["wc"]
        near = self.by_wc[first][0].station if self.by_wc.get(first) else (self.dock or "")
        rack = self.storage_for(self.dock or near) if self.rack_free else None
        if rack is None and self.rack_free:  # racks are full: wait for room
            while rack is None:
                yield env.timeout(30)
                rack = self.storage_for(self.dock or near)
        if rack is not None:
            self.rack_free[rack] -= o.pallets
            if self.dock and o.material_at > 0:
                yield from self.transport(o, self.dock, rack, "store")
            self.log("pallet_stored", rack, "", o.number, {"pallets": o.pallets})
            o.rack = rack
        else:
            o.rack = self.dock or near
        o.stored.succeed()

    def pick_machine(self, wc: str) -> Machine:
        pool = self.by_wc[wc]
        up = [m for m in pool if m.down_until <= self.env.now] or pool
        return min(up, key=lambda m: (len(m.queue) + (1 if m.job else 0), m.code))

    def batch_proc(self, o: Order, b: int, qty: float):
        env = self.env
        yield o.stored
        at = o.rack or ""
        prev: Machine | None = None
        for k, op in enumerate(o.route):
            self._jid += 1
            job = Job(self._jid, o, b, qty, op, (o.rank, o.due, -o.priority, o.seq, b, k), env.event(), o.item, at, prev)
            m = self.pick_machine(op["wc"])
            job.home = m
            job.joined = env.now
            m.queue.append(job)
            m.queue.sort(key=lambda j: j.prio)
            self.log("queue_join", m.code, "", o.number, {"j": job.jid, "op": op["code"], "b": b})
            self.wake(m.wc)
            yield job.done
            prev = job.src_machine
            at = prev.station
        # the finished batch goes to the racks (or stays on the floor when there are none)
        yield from self.finish_batch(o, prev, at)

    def finish_batch(self, o: Order, m: Machine, at: str):
        rack = self.storage_for(at)
        if rack is not None:
            self.rack_free[rack] -= 1
            self.free_slot(m)
            yield from self.transport(o, at, rack, "finished")
            self.log("pallet_stored", rack, "", o.number, {"finished": True})
            self.env.process(self.ship(o, rack))
        else:
            self.free_slot(m)

    def ship(self, o: Order, rack: str):
        yield self.env.timeout(float(self.snap.get("ship_delay_min", 480)))
        self.rack_free[rack] += 1
        self.log("shipped", rack, "", o.number, None)

    def free_slot(self, m: Machine | None):
        if m is None:
            return
        m.buf_used = max(0, m.buf_used - 1)
        if m.slot is not None:
            ev, m.slot = m.slot, None
            ev.succeed()

    # ---------------------------------------------------------------- machines

    def take_job(self, m: Machine):
        if m.queue:
            return m.queue.pop(0)
        best = None
        for d in self.by_wc[m.wc]:
            if d is m or not d.queue:
                continue
            stuck = d.job is not None or d.state in ("down", "off", "blocked")
            if stuck and (best is None or len(d.queue) > len(best.queue)):
                best = d
        return best.queue.pop(0) if best else None

    def boundary_proc(self, wc: str):
        for t in self.cal[wc].boundaries():
            if t > self.env.now:
                yield self.env.timeout(t - self.env.now)
            self.wake(wc)

    def operator_clock(self, op: Operator):
        times = sorted({x for w in op.slots.w for x in w} | {x for b in op.breaks for x in b})
        for t in times:
            if t > self.env.now:
                yield self.env.timeout(t - self.env.now)
            self.refresh_operator(op)

    def machine_proc(self, m: Machine):
        env = self.env
        cal = self.cal[m.wc]
        if m.mtbf:
            m.fail_in = m.rng.expovariate(1.0 / m.mtbf)
        self.set_machine(m, "off")
        while True:
            now = env.now
            if cal.open_end(now) is None:
                self.set_machine(m, "off")
                nxt = cal.next_start(now)
                if nxt is None:
                    return
                yield env.timeout(nxt - now)
                continue
            if m.down_until > now + 1e-9:
                self.set_machine(m, "down")
                yield env.timeout(m.down_until - now)
                continue
            if m.buf_used >= m.buffer:
                self.set_machine(m, "blocked")
                m.slot = env.event()
                yield m.slot
                continue
            job = self.take_job(m)
            if job is None:
                self.set_machine(m, "idle")
                end = cal.open_end(now)
                yield self.sig[m.wc] | env.timeout(max(end - now, 0.001))
                continue
            yield from self.run_job(m, job)

    def run_job(self, m: Machine, job: Job):
        env = self.env
        o = job.order
        cal = self.cal[m.wc]
        m.job = job
        self.log("queue_leave", job.home.code if job.home else m.code, "", o.number, {"j": job.jid, "wait": round(env.now - job.joined, 3), "by": m.code})
        if job.at != m.station:  # the batch is fetched: from the rack for the first operation, from the last machine's buffer after that
            self.set_machine(m, "starved")
            first_fetch = job.src_machine is None
            yield from self.transport(o, job.at, m.station, "fetch")
            if first_fetch and not o.freed_material and o.rack in self.rack_free:
                o.freed_material = True
                self.rack_free[o.rack] += o.pallets
            self.free_slot(job.src_machine)
        elif job.src_machine is not None:
            self.free_slot(job.src_machine)
        job.at = m.station
        setup = 0.0 if m.last_group == job.group else float(job.op.get("setup_min", 0))
        run = float(job.op.get("run_min_per_unit", 0)) * job.qty / m.speed
        self.log("op_start", m.code, "", o.number, {"j": job.jid, "op": job.op["code"], "b": job.batch, "setup": round(setup, 3), "run": round(run, 3)})
        for phase, left in (("setup", setup), ("run", run)):
            guard = 0
            while left > 1e-9:
                guard += 1
                if guard > 100000:
                    raise RuntimeError("the simulation did not advance")
                now = env.now
                end_open = cal.open_end(now)
                if end_open is None:
                    self.set_machine(m, "off")
                    nxt = cal.next_start(now)
                    if nxt is None:
                        yield env.timeout(max(self.end - now, 1.0) + 1.0)
                    else:
                        yield env.timeout(nxt - now)
                    continue
                if m.down_until > now + 1e-9:
                    self.set_machine(m, "down")
                    yield env.timeout(m.down_until - now)
                    continue
                self.set_machine(m, "unmanned")
                op = yield self.request_operator(m, job.prio)
                try:
                    yield from self.walk(op, m.station)
                    now = env.now
                    end_open = cal.open_end(now)
                    slot_end = op.slots.open_end(now)
                    if end_open is None or slot_end is None or m.down_until > now + 1e-9:
                        continue
                    seg = min(left, end_open - now, slot_end - now)
                    if seg <= 1e-9:
                        continue
                    fails = m.fail_in <= seg
                    work = m.fail_in if fails else seg
                    self.set_machine(m, phase)
                    self.set_operator(op, "working")
                    self.log("op_work", m.code, op.code, o.number, {"j": job.jid, "phase": phase, "min": round(work, 3)})
                    yield env.timeout(work)
                    left -= work
                    if m.mtbf:
                        m.fail_in -= work
                finally:
                    self.release_operator(op)
                if fails:
                    repair = max(5.0, m.rng.expovariate(1.0 / m.mttr))
                    m.down_until = env.now + repair
                    m.fail_in = m.rng.expovariate(1.0 / m.mtbf)
                    self.log("breakdown", m.code, "", o.number, {"repair": round(repair, 3)})
                    self.set_machine(m, "down")
        scrapped = sum(1 for _ in range(int(job.qty)) if m.rng.random() < m.scrap) if m.scrap > 0 else 0
        if scrapped:
            o.scrap += scrapped
            self.log("scrap", m.code, "", o.number, {"j": job.jid, "n": scrapped})
        m.last_group = job.group
        m.job = None
        m.buf_used += 1
        job.src_machine = m
        self.log("op_end", m.code, "", o.number, {"j": job.jid, "op": job.op["code"], "b": job.batch})
        if job.op is o.route[-1]:
            o.batches_left -= 1
            if o.batches_left == 0:
                good = max(0.0, o.qty - o.scrap)
                self.log("order_done", m.code, "", o.number, {"good": round(good, 3), "qty": o.qty, "due": o.due, "late": env.now > o.due + 1e-9, "release": round(o.released_at, 3)})
        self.set_machine(m, "idle")
        job.done.succeed()

    # ---------------------------------------------------------------- running

    def cancel(self):
        self._cancel = True

    def run(self, progress=None):
        for wc in self.cal:
            self.env.process(self.boundary_proc(wc))
        for op in self.operators.values():
            self.set_operator(op, "off")
            self.env.process(self.operator_clock(op))
        for m in self.machines.values():
            self.env.process(self.machine_proc(m))
        for o in self.orders:
            self.env.process(self.order_proc(o))
        step = 360.0
        t = 0.0
        while t < self.end:
            t = min(self.end, t + step)
            self.env.run(until=t)
            if self._cancel:
                raise Cancelled()
            if progress:
                progress(t / self.end)
        return self.events

    def meta(self) -> dict:
        return {
            "end_min": self.end,
            "start_station": self.dock or self.break_area or (min(self.machines) if self.machines else ""),
            "forklifts": [f["code"] for f in (self.snap.get("forklifts") or [{"code": "FORKLIFT-1"}])],
            "machines": [{"code": m.code, "wc": m.wc} for m in sorted(self.machines.values(), key=lambda x: x.code)],
            "operators": sorted(self.operators),
            "orders": [{"number": o.number, "due_min": o.due, "qty": o.qty, "release_min": o.release} for o in self.orders],
        }
