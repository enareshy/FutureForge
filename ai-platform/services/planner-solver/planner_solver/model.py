"""The sequencing model (OR-tools CP-SAT).

It decides the order of work orders on the machines: which machine each operation uses and in what order, minimising weighted lateness, late orders and changeover
time. Time is in minutes from now; durations already carry the calendar stretch the caller applied. It is a simplified model on purpose (the calling platform places the
order it returns with its own, exact scheduler), so it needs only what decides the order: durations, eligible machines, precedence inside a work order, release times,
what is already booked on each machine, due dates and the changeover matrix.
"""

from __future__ import annotations

import math
from typing import Any

from ortools.sat.python import cp_model

DEFAULT_WEIGHTS = {"lateness": 1, "lateOrders": 60, "changeover": 1}
MAX_CIRCUIT_OPS = 60  # sequence-dependent changeover is modelled with a circuit per machine; above this many candidate operations the machine falls back to no-overlap only


def _norm(text: Any) -> str:
    return str(text or "").strip().lower()


def _minutes(value: Any, default: int = 0) -> int:
    try:
        return max(0, int(math.ceil(float(value))))
    except (TypeError, ValueError):
        return default


def _w(value: Any) -> int:
    """A weight as a whole number; a missing or fractional one is rounded, never an error."""
    try:
        return max(0, int(round(float(value))))
    except (TypeError, ValueError):
        return 0


class _Matrix:
    """Changeover minutes between setup groups: the work centre's own entry, else the default one; a missing pair costs nothing."""

    def __init__(self, rows: list[dict[str, Any]]):
        self._rows = {(r.get("nodeId"), _norm(r.get("from")), _norm(r.get("to"))): float(r.get("minutes", 0)) for r in rows or []}

    def minutes(self, node: Any, a: str, b: str) -> int:
        if not a or not b or _norm(a) == _norm(b):
            return 0
        key = (_norm(a), _norm(b))
        value = self._rows.get((node, *key), self._rows.get((None, *key), 0))
        return _minutes(value)


def solve(payload: dict[str, Any]) -> dict[str, Any]:
    work_orders = payload.get("workOrders") or []
    weights = {**DEFAULT_WEIGHTS, **(payload.get("weights") or {})}
    limit = max(0.5, min(120.0, float(payload.get("timeLimitSeconds", 5))))
    matrix = _Matrix(payload.get("changeovers") or [])
    busy = payload.get("busy") or {}
    if not work_orders:
        return {"status": "EMPTY", "sequence": [], "operations": {}, "objective": 0, "seconds": 0.0}

    ops = [(wo, op) for wo in work_orders for op in wo.get("ops", [])]
    total = sum(max(1, _minutes(op.get("minutes"), 1)) for _, op in ops)
    max_co = max([_minutes(r.get("minutes")) for r in payload.get("changeovers") or []] or [0])
    release_max = max([_minutes(op.get("release")) for _, op in ops] or [0])
    busy_max = max([_minutes(iv[1]) for spans in busy.values() for iv in spans] or [0])
    horizon = release_max + busy_max + total + max_co * len(ops) + 1

    m = cp_model.CpModel()
    start, end, present, interval = {}, {}, {}, {}
    on_machine: dict[str, list[tuple[Any, Any]]] = {}
    for _wo, op in ops:
        oid = op["id"]
        dur = max(1, _minutes(op.get("minutes"), 1))
        start[oid] = m.NewIntVar(_minutes(op.get("release")), horizon, f"s{oid}")
        end[oid] = m.NewIntVar(0, horizon, f"e{oid}")
        machines = [str(x) for x in (op.get("machines") or [])]
        if not machines:
            m.Add(end[oid] == start[oid] + dur)
            continue
        lits = []
        for mid in machines:
            lit = m.NewBoolVar(f"p{oid}_{mid}")
            present[(oid, mid)] = lit
            interval[(oid, mid)] = m.NewOptionalIntervalVar(start[oid], dur, end[oid], lit, f"i{oid}_{mid}")
            on_machine.setdefault(mid, []).append((oid, op))
            lits.append(lit)
        m.AddExactlyOne(lits)

    # What is already booked on a machine (other work orders, maintenance, kept operations) cannot be used.
    # Only machines that sent operations can use matter, and overlapping bookings are merged so they cannot make the model infeasible.
    for mid, members in on_machine.items():
        ivs = [interval[(oid, mid)] for oid, _ in members]
        spans = sorted((_minutes(a), _minutes(b)) for a, b in busy.get(mid, []) if _minutes(b) > _minutes(a))
        merged: list[list[int]] = []
        for lo, hi in spans:
            if merged and lo <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], hi)
            else:
                merged.append([lo, hi])
        for k, (lo, hi) in enumerate(merged):
            ivs.append(m.NewFixedSizeIntervalVar(lo, hi - lo, f"busy{mid}_{k}"))
        if len(ivs) > 1:
            m.AddNoOverlap(ivs)

    # Precedence inside a work order.
    for wo in work_orders:
        chain = sorted(wo.get("ops", []), key=lambda o: o.get("sequence", 0))
        for a, b in zip(chain, chain[1:]):
            m.Add(start[b["id"]] >= end[a["id"]])

    cost_terms: list[Any] = []
    # Lateness against the due date of the last operation of each work order.
    for wo in work_orders:
        chain = sorted(wo.get("ops", []), key=lambda o: o.get("sequence", 0))
        if not chain or wo.get("due") is None:
            continue
        due = _minutes(wo["due"])
        late = m.NewIntVar(0, horizon, f"late{wo['id']}")
        m.Add(late >= end[chain[-1]["id"]] - due)
        flag = m.NewBoolVar(f"lateflag{wo['id']}")
        m.Add(late <= horizon * flag)
        cost_terms.append(_w(weights["lateness"]) * late)
        cost_terms.append(_w(weights["lateOrders"]) * flag)

    # Sequence-dependent changeovers: a circuit over the operations that can run on a machine.
    group_of = {op["id"]: op.get("group") or "" for _, op in ops}
    node_of = {op["id"]: op.get("nodeId") for _, op in ops}
    if payload.get("changeovers"):
        for mid, members in on_machine.items():
            if len(members) < 2 or len(members) > MAX_CIRCUIT_OPS or not any(group_of[oid] for oid, _ in members):
                continue
            arcs = []
            ids = [oid for oid, _ in members]
            for idx, oid in enumerate(ids, start=1):
                arcs.append((0, idx, m.NewBoolVar(f"first{mid}_{oid}")))
                arcs.append((idx, 0, m.NewBoolVar(f"last{mid}_{oid}")))
                arcs.append((idx, idx, present[(oid, mid)].Not()))
            for i, a in enumerate(ids, start=1):
                for j, b in enumerate(ids, start=1):
                    if i == j:
                        continue
                    lit = m.NewBoolVar(f"arc{mid}_{a}_{b}")
                    gap = matrix.minutes(node_of[b], group_of[a], group_of[b])
                    m.Add(start[b] >= end[a] + gap).OnlyEnforceIf(lit)
                    if gap:
                        cost_terms.append(_w(weights["changeover"]) * gap * lit)
                    arcs.append((i, j, lit))
            empty = m.NewBoolVar(f"empty{mid}")
            arcs.append((0, 0, empty))
            m.AddBoolOr([present[(oid, mid)] for oid in ids]).OnlyEnforceIf(empty.Not())
            m.AddBoolAnd([present[(oid, mid)].Not() for oid in ids]).OnlyEnforceIf(empty)
            m.AddCircuit(arcs)

    # A small preference for finishing early keeps the schedule tight without changing what matters.
    ends = [end[op["id"]] for _, op in ops]
    makespan = m.NewIntVar(0, horizon, "makespan")
    m.AddMaxEquality(makespan, ends)
    m.Minimize(sum(cost_terms) * 100 + makespan)

    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = limit
    solver.parameters.random_seed = int(payload.get("seed", 1))
    solver.parameters.num_search_workers = max(1, min(4, int(payload.get("workers", 4))))
    status = solver.Solve(m)
    name = solver.StatusName(status)
    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return {"status": name, "sequence": [], "operations": {}, "objective": None, "seconds": solver.WallTime()}

    placed = {}
    for _wo, op in ops:
        oid = op["id"]
        machine = next((mid for mid in map(str, op.get("machines") or []) if solver.Value(present[(oid, mid)])), None)
        placed[str(oid)] = {"start": solver.Value(start[oid]), "end": solver.Value(end[oid]), "machine": machine}
    first_start = {}
    for wo in work_orders:
        chain = sorted(wo.get("ops", []), key=lambda o: o.get("sequence", 0))
        if chain:
            first_start[wo["id"]] = (placed[str(chain[0]["id"])]["start"], str(wo["id"]))
    sequence = [wid for wid, _ in sorted(first_start.items(), key=lambda kv: kv[1])]
    return {"status": name, "sequence": sequence, "operations": placed, "objective": solver.ObjectiveValue() / 100, "bound": solver.BestObjectiveBound() / 100, "seconds": solver.WallTime()}
