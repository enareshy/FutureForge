"""A small factory snapshot for the tests: three work centres, a goods-in dock, two racks and a break table."""

from __future__ import annotations

import copy
import math

DAY = 1440


def windows(days: int, start_h=6, end_h=14, weekdays=(0, 1, 2, 3, 4)):
    return [[d * DAY + start_h * 60, d * DAY + end_h * 60] for d in range(days) if d % 7 in weekdays]


def build(days=30, seed=1, orders=100, weld_runs=12, extra_weld=False, rack_x=30.0, mtbf=2400.0, scrap=0.0):
    st = {
        "CUT-1": {"x": 4, "y": 4, "kind": "machine", "wc": "CUT"},
        "CUT-2": {"x": 8, "y": 4, "kind": "machine", "wc": "CUT"},
        "WELD-1": {"x": 16, "y": 4, "kind": "machine", "wc": "WELD"},
        "PAINT-1": {"x": 24, "y": 4, "kind": "machine", "wc": "PAINT"},
        "DOCK": {"x": 2, "y": 20, "kind": "dock"},
        "RACK-1": {"x": rack_x, "y": 20, "kind": "rack", "capacity": 30},
        "BREAK": {"x": 2, "y": 24, "kind": "break"},
    }
    names = list(st)
    dist = {a: {b: round(math.hypot(st[a]["x"] - st[b]["x"], st[a]["y"] - st[b]["y"]), 3) for b in names if b != a} for a in names}
    wc_windows = windows(days)
    breaks = [[d * DAY + 10 * 60, d * DAY + 10 * 60 + 30] for d in range(days) if d % 7 in (0, 1, 2, 3, 4)]
    weld_w = wc_windows + (windows(days, 14, 22) if extra_weld else [])
    ops = [
        {"code": "OP10", "wc": "CUT", "setup_min": 10, "run_min_per_unit": 2.0},
        {"code": "OP20", "wc": "WELD", "setup_min": 15, "run_min_per_unit": float(weld_runs)},
        {"code": "OP30", "wc": "PAINT", "setup_min": 5, "run_min_per_unit": 1.0},
    ]
    orders_ = [
        {"number": f"WO-{i:03d}", "item": f"ITEM-{i % 4}", "qty": 10, "due_min": (int(i * 24 / orders) + 5) * DAY + 14 * 60, "release_min": int(i * 24 / orders) * DAY, "priority": 3, "batch_size": 10, "material_min": 0, "route": ops}
        for i in range(orders)
    ]
    operators = [
        {"code": "OP-A", "skills": [], "windows": wc_windows, "breaks": breaks},
        {"code": "OP-B", "skills": [], "windows": wc_windows, "breaks": breaks},
        {"code": "OP-C", "skills": [], "windows": wc_windows, "breaks": breaks},
    ]
    if extra_weld:
        operators.append({"code": "OP-N", "skills": ["WELD"], "windows": windows(days, 14, 22), "breaks": []})
    return {
        "name": "test", "days": days, "seed": seed, "stations": st, "distances": dist,
        "work_centres": [{"code": "CUT", "windows": wc_windows}, {"code": "WELD", "windows": weld_w}, {"code": "PAINT", "windows": wc_windows}],
        "machines": [
            {"code": "CUT-1", "wc": "CUT", "mtbf_min": mtbf, "mttr_min": 90, "scrap_rate": scrap},
            {"code": "CUT-2", "wc": "CUT", "mtbf_min": mtbf, "mttr_min": 90, "scrap_rate": scrap},
            {"code": "WELD-1", "wc": "WELD", "mtbf_min": mtbf, "mttr_min": 90, "scrap_rate": scrap},
            {"code": "PAINT-1", "wc": "PAINT", "mtbf_min": mtbf, "mttr_min": 90, "scrap_rate": scrap},
        ],
        "operators": operators,
        "forklifts": [{"code": "FORKLIFT-1", "speed_mps": 1.5}],
        "walk_speed_mps": 1.2,
        "orders": orders_,
    }


def clone(snap):
    return copy.deepcopy(snap)
