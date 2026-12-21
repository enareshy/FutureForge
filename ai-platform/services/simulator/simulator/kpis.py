"""The KPIs, worked out from the event log alone (so what the service reports can always be checked against the log it returns).

Times are minutes from the start of the run; the KPIs are given in hours, percent and metres.
"""

from __future__ import annotations

EXPLAIN = {
    "throughput_per_day": "Good units of finished orders per day: what the plant really delivered, scrap taken out.",
    "wip_average": "Orders released but not finished, on average over the run (time-weighted): the work in progress.",
    "lead_time_hours": "Hours from an order's release to its last operation finishing, averaged over the finished orders.",
    "on_time_percent": "Share of finished orders that were ready by their due date.",
    "late_orders": "Finished orders that were late, plus unfinished orders whose due date has already passed.",
    "utilisation": "Time a machine or a person was really working (set-up and run) over the time it was scheduled to be available.",
    "queue": "Jobs waiting in front of a station: the average and the longest, and the average hours a job waited.",
    "starved_hours": "Scheduled hours a machine waited for work or for material to be brought to it.",
    "blocked_hours": "Scheduled hours a machine could not start because its finished work had nowhere to go.",
    "unmanned_hours": "Scheduled hours a machine had a job but no operator free to work on it.",
    "walking_metres_per_shift": "Metres an operator walks per shift worked, between stations and to the break area.",
    "travel_metres_per_shift": "Metres people walk plus metres forklifts drive, for each operator shift worked: how much the layout makes things travel.",
    "bottleneck": "The station that is busiest and has the longest queue, leaving out stations that are mostly blocked by the one after them: where more capacity would help most.",
}


def _r(x: float, n: int = 2) -> float:
    return round(float(x), n)


def compute(events: list, meta: dict) -> dict:
    end = float(meta["end_min"])
    days = max(end / 1440.0, 1e-9)
    machines = {m["code"]: m for m in meta["machines"]}
    operators = list(meta["operators"])

    m_state: dict[str, tuple[str, float]] = {c: ("off", 0.0) for c in machines}
    m_time = {c: {} for c in machines}
    o_state: dict[str, tuple[str, float]] = {c: ("off", 0.0) for c in operators}
    o_time = {c: {} for c in operators}
    o_shifts = {c: 0 for c in operators}
    walked = {c: 0.0 for c in operators}
    forklift = 0.0

    q_len = {c: 0 for c in machines}
    q_last = {c: 0.0 for c in machines}
    q_area = {c: 0.0 for c in machines}
    q_max = {c: 0 for c in machines}
    waits = {c: [] for c in machines}

    wip = 0
    wip_last = 0.0
    wip_area = 0.0
    wip_max = 0
    released: dict[str, float] = {}
    done: dict[str, dict] = {}
    done_at: dict[str, float] = {}

    for t, kind, obj, person, order, detail in events:
        if kind == "machine_state" and obj in m_state:
            st, since = m_state[obj]
            m_time[obj][st] = m_time[obj].get(st, 0.0) + (t - since)
            m_state[obj] = (detail, t)
        elif kind == "operator_state" and person in o_state:
            st, since = o_state[person]
            o_time[person][st] = o_time[person].get(st, 0.0) + (t - since)
            if st == "off" and detail != "off":
                o_shifts[person] += 1
            o_state[person] = (detail, t)
        elif kind == "walk" and person in walked:
            walked[person] += float(detail["m"])
        elif kind == "haul" and not (detail or {}).get("conveyor"):
            forklift += float(detail["m"])
        elif kind in ("queue_join", "queue_leave") and obj in q_len:
            q_area[obj] += q_len[obj] * (t - q_last[obj])
            q_last[obj] = t
            if kind == "queue_join":
                q_len[obj] += 1
                q_max[obj] = max(q_max[obj], q_len[obj])
            else:
                q_len[obj] -= 1
                waits[obj].append(float(detail["wait"]))
        elif kind == "order_released":
            wip_area += wip * (t - wip_last)
            wip_last = t
            wip += 1
            wip_max = max(wip_max, wip)
            released[order] = t
        elif kind == "order_done":
            wip_area += wip * (t - wip_last)
            wip_last = t
            wip -= 1
            done[order] = detail
            done_at[order] = t

    for c, (st, since) in m_state.items():
        m_time[c][st] = m_time[c].get(st, 0.0) + (end - since)
    for c, (st, since) in o_state.items():
        o_time[c][st] = o_time[c].get(st, 0.0) + (end - since)
    for c, length in q_len.items():
        q_area[c] += length * (end - q_last[c])
    wip_area += wip * (end - wip_last)

    per_machine = {}
    for c, m in machines.items():
        tm = m_time[c]
        scheduled = end - tm.get("off", 0.0)
        busy = tm.get("run", 0.0) + tm.get("setup", 0.0)
        per_machine[c] = {
            "work_centre": m["wc"],
            "utilisation_percent": _r(100 * busy / scheduled, 1) if scheduled > 0 else 0.0,
            "run_hours": _r(tm.get("run", 0.0) / 60),
            "setup_hours": _r(tm.get("setup", 0.0) / 60),
            "down_hours": _r(tm.get("down", 0.0) / 60),
            "starved_hours": _r((tm.get("idle", 0.0) + tm.get("starved", 0.0)) / 60),
            "blocked_hours": _r(tm.get("blocked", 0.0) / 60),
            "unmanned_hours": _r(tm.get("unmanned", 0.0) / 60),
            "scheduled_hours": _r(scheduled / 60),
            "queue_average": _r(q_area[c] / end, 2) if end > 0 else 0.0,
            "queue_max": q_max[c],
            "wait_hours": _r(sum(waits[c]) / len(waits[c]) / 60, 2) if waits[c] else 0.0,
            "jobs": len(waits[c]),
        }
    per_operator = {}
    for c in operators:
        tm = o_time[c]
        avail = end - tm.get("off", 0.0) - tm.get("break", 0.0)
        per_operator[c] = {
            "utilisation_percent": _r(100 * tm.get("working", 0.0) / avail, 1) if avail > 0 else 0.0,
            "working_hours": _r(tm.get("working", 0.0) / 60),
            "walking_hours": _r(tm.get("walking", 0.0) / 60),
            "walked_metres": _r(walked[c], 1),
            "shifts": o_shifts[c],
        }

    # orders
    due = {o["number"]: float(o["due_min"]) for o in meta["orders"]}
    per_day = [0.0] * max(1, int(-(-end // 1440)))
    lead = {}
    late_done = 0
    for n, d in done.items():
        day = min(len(per_day) - 1, int(done_at[n] // 1440))
        per_day[day] += float(d["good"])
        lead[n] = _r((done_at[n] - released[n]) / 60)
        if done_at[n] > due[n] + 1e-9:
            late_done += 1
    unfinished_late = sum(1 for n, dd in due.items() if n not in done and dd < end - 1e-9 and n in released)
    finished = len(done)
    shifts = sum(o_shifts.values())
    total_walk = sum(walked.values())

    # the bottleneck: busiest station, and among the busy ones the one with the longest queue.
    # A station that spends over half its scheduled time blocked is a victim of the one after it, not the cause, so it is only named when every station is like that.
    top_q = max([v["queue_average"] for v in per_machine.values()] + [1e-9])
    bottleneck = None
    if per_machine:
        causes = {c: v for c, v in per_machine.items() if v["blocked_hours"] <= 0.5 * v["scheduled_hours"]} or per_machine
        best = max(causes.items(), key=lambda kv: (kv[1]["utilisation_percent"] / 100 + 0.5 * kv[1]["queue_average"] / top_q, kv[0]))
        # it only holds output back when it is really busy or work piles up in front of it; in a lightly loaded plant demand sets the pace
        holds_back = best[1]["utilisation_percent"] >= 60 or best[1]["queue_average"] >= 1
        bottleneck = {"station": best[0], "work_centre": best[1]["work_centre"], "utilisation_percent": best[1]["utilisation_percent"], "queue_average": best[1]["queue_average"], "holds_back": holds_back}

    return {
        "throughput_per_day": _r(sum(per_day) / days, 2),
        "throughput_by_day": [_r(x, 1) for x in per_day],
        "units_delivered": _r(sum(per_day), 1),
        "orders_total": len(due),
        "orders_finished": finished,
        "wip_average": _r(wip_area / end, 2) if end > 0 else 0.0,
        "wip_max": wip_max,
        "lead_time_hours": _r(sum(lead.values()) / finished) if finished else 0.0,
        "lead_time_by_order": lead,
        "on_time_percent": _r(100 * (finished - late_done) / finished, 1) if finished else 0.0,
        "late_orders": late_done + unfinished_late,
        "walking_metres_total": _r(total_walk, 1),
        "forklift_metres_total": _r(forklift, 1),
        "travel_metres_per_shift": _r((total_walk + forklift) / shifts, 1) if shifts else 0.0,
        "walking_metres_per_shift": _r(total_walk / shifts, 1) if shifts else 0.0,
        "machines": per_machine,
        "operators": per_operator,
        "bottleneck": bottleneck,
        "explain": EXPLAIN,
    }
