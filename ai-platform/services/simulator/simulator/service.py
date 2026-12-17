"""Check a snapshot, run it, and return the event log with the KPIs."""

from __future__ import annotations

from itertools import pairwise

from simulator import kpis
from simulator.engine import Sim

MAX_DAYS = 120
MAX_ORDERS = 5000


class SnapshotError(ValueError):
    """The snapshot cannot be simulated; ``messages`` say why in plain words."""

    def __init__(self, messages: list[str]):
        super().__init__("; ".join(messages))
        self.messages = messages


def check(snap: dict) -> list[str]:
    problems: list[str] = []
    for key in ("days", "work_centres", "machines", "operators", "orders"):
        if key not in snap:
            problems.append(f"The snapshot has no '{key}'.")
    if problems:
        return problems
    try:
        days = float(snap["days"])
    except (TypeError, ValueError):
        return ["The number of days must be a number."]
    if not 1 <= days <= MAX_DAYS:
        problems.append(f"Simulate between 1 and {MAX_DAYS} days.")
    if len(snap["orders"]) > MAX_ORDERS:
        problems.append(f"{len(snap['orders'])} orders is more than one run takes ({MAX_ORDERS}).")
    stations = snap.get("stations", {})
    dist = snap.get("distances", {})
    wcs = {w["code"] for w in snap["work_centres"]}
    by_wc: dict[str, list[str]] = {}
    for m in snap["machines"]:
        if m["wc"] not in wcs:
            problems.append(f"Machine {m['code']} is not in any work centre, so nothing links it to the flow. Put it in a work centre first.")
            continue
        by_wc.setdefault(m["wc"], []).append(m["code"])
        if m["code"] not in stations:
            problems.append(f"Machine {m['code']} has no place on the layout. Place it first.")
    for o in snap["orders"]:
        if not o.get("route"):
            problems.append(f"Order {o['number']} has no route.")
        for op in o.get("route", []):
            if not by_wc.get(op["wc"]):
                problems.append(f"Order {o['number']}, operation {op['code']}, needs work centre {op['wc']}, which has no machine.")
    if problems:
        return problems

    def pair(a: str, b: str):
        if a == b:
            return True
        row = dist.get(a, {}).get(b)
        back = dist.get(b, {}).get(a)
        return row is not None or back is not None

    fixed = [c for c, s in stations.items() if s.get("kind") in ("dock", "rack", "break")]
    for codes in by_wc.values():
        for code in codes:
            for other in fixed:
                if not pair(code, other):
                    label = stations[other].get("kind", "place")
                    problems.append(f"There is no walking path between machine {code} and the {label} {other}. Check that no machine or wall closes the aisle.")
    for o in snap["orders"]:
        r = o.get("route", [])
        for a, b in pairwise(r):
            for ca in by_wc.get(a["wc"], []):
                for cb in by_wc.get(b["wc"], []):
                    if not pair(ca, cb):
                        problems.append(f"There is no walking path between machine {ca} and machine {cb}. Check that no machine or wall closes the aisle.")
    seen = set()
    out = []
    for p in problems:
        if p not in seen:
            seen.add(p)
            out.append(p)
    return out[:12]


def simulate(snap: dict, progress=None, sim_out: list | None = None) -> dict:
    problems = check(snap)
    if problems:
        raise SnapshotError(problems)
    sim = Sim(snap)
    if sim_out is not None:
        sim_out.append(sim)
    events = sim.run(progress)
    meta = sim.meta()
    return {"seed": snap.get("seed", 1), "days": snap["days"], "meta": meta, "events": events, "kpis": kpis.compute(events, meta)}
