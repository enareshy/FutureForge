import json

import pytest
from factory import DAY, build, clone

from simulator import kpis
from simulator.service import SnapshotError, check, simulate


def run(**kw):
    return simulate(build(**kw))


def test_same_seed_gives_the_same_log_and_kpis():
    a, b = run(seed=7), run(seed=7)
    assert a["events"] == b["events"]
    assert json.dumps(a["kpis"], sort_keys=True) == json.dumps(b["kpis"], sort_keys=True)
    assert run(seed=8)["events"] != a["events"]


def test_a_second_shift_on_the_bottleneck_lowers_late_orders_and_raises_throughput():
    base, more = run(), run(extra_weld=True)
    assert base["kpis"]["bottleneck"]["station"] == "WELD-1"
    assert more["kpis"]["late_orders"] < base["kpis"]["late_orders"]
    assert more["kpis"]["throughput_per_day"] > base["kpis"]["throughput_per_day"]
    assert more["kpis"]["lead_time_hours"] < base["kpis"]["lead_time_hours"]


def test_moving_the_rack_closer_lowers_travel():
    far, near = run(rack_x=60.0), run(rack_x=3.0)
    assert near["kpis"]["forklift_metres_total"] < far["kpis"]["forklift_metres_total"]
    assert near["kpis"]["travel_metres_per_shift"] < far["kpis"]["travel_metres_per_shift"]


def test_a_machine_with_no_work_centre_is_refused_in_plain_words():
    snap = build()
    snap["machines"].append({"code": "LOOSE-1", "wc": "NOWHERE"})
    with pytest.raises(SnapshotError) as err:
        simulate(snap)
    assert "LOOSE-1" in err.value.messages[0] and "work centre" in err.value.messages[0]


def test_a_machine_with_no_walking_path_is_refused():
    snap = build()
    for other in snap["distances"]["WELD-1"]:
        snap["distances"]["WELD-1"][other] = None
    for row in snap["distances"].values():
        row["WELD-1"] = None
    problems = check(snap)
    assert problems and "no walking path" in problems[0] and "WELD-1" in problems[0]


def test_a_work_centre_without_a_machine_is_refused():
    snap = build()
    snap["machines"] = [m for m in snap["machines"] if m["wc"] != "PAINT"]
    assert any("PAINT" in p and "no machine" in p for p in check(snap))


def test_the_kpis_the_service_returns_match_the_log():
    r = run(seed=3, scrap=0.05)
    ev, meta, k = r["events"], r["meta"], r["kpis"]
    # recomputing from the log gives the same numbers
    assert kpis.compute(ev, meta) == k
    # and an independent count agrees on the simple ones
    done = [e for e in ev if e[1] == "order_done"]
    released = {e[4]: e[0] for e in ev if e[1] == "order_released"}
    assert k["orders_finished"] == len(done)
    assert k["units_delivered"] == pytest.approx(sum(e[5]["good"] for e in done), abs=0.1)
    assert k["lead_time_hours"] == pytest.approx(sum(e[0] - released[e[4]] for e in done) / 60 / len(done), abs=0.01)
    due = {o["number"]: o["due_min"] for o in meta["orders"]}
    assert k["on_time_percent"] == pytest.approx(100 * sum(1 for e in done if e[0] <= due[e[4]]) / len(done), abs=0.1)
    # a machine's busy time is the sum of its op_work events
    work = {}
    for e in ev:
        if e[1] == "op_work":
            work[e[2]] = work.get(e[2], 0.0) + e[5]["min"]
    for code, m in k["machines"].items():
        assert (m["run_hours"] + m["setup_hours"]) * 60 == pytest.approx(work.get(code, 0.0), abs=1.0)
    assert k["wip_max"] >= 1
    assert set(k["explain"]) >= {"throughput_per_day", "bottleneck", "utilisation", "queue", "walking_metres_per_shift"}


def test_breakdowns_and_scrap_have_an_effect():
    steady = run(mtbf=None)
    flaky = run(mtbf=120.0)
    assert flaky["kpis"]["machines"]["WELD-1"]["down_hours"] > steady["kpis"]["machines"]["WELD-1"]["down_hours"] == 0
    scrappy = run(scrap=0.3)
    assert scrappy["kpis"]["units_delivered"] < run(scrap=0.0)["kpis"]["units_delivered"]


def test_a_smaller_batch_size_changes_the_flow():
    snap = build(orders=20)
    small = clone(snap)
    for o in small["orders"]:
        o["batch_size"] = 2
    a, b = simulate(snap)["kpis"], simulate(small)["kpis"]
    assert a["machines"]["WELD-1"]["setup_hours"] != b["machines"]["WELD-1"]["setup_hours"] or a["lead_time_hours"] != b["lead_time_hours"]


def test_a_conveyor_replaces_the_forklift_between_linked_stations():
    snap = build(orders=20)
    snap["conveyors"] = [{"from": "CUT-1", "to": "WELD-1", "speed_mps": 0.5, "capacity": 5}, {"from": "CUT-2", "to": "WELD-1", "speed_mps": 0.5, "capacity": 5}]
    r = simulate(snap)
    assert any(e[1] == "haul" and (e[5] or {}).get("conveyor") for e in r["events"])


def test_a_conveyor_ride_takes_as_long_as_the_conveyor_on_the_layout_is():
    def rides(metres):
        snap = build(orders=10)
        snap["conveyors"] = [{"from": "CUT-1", "to": "WELD-1", "speed_mps": 0.5, "capacity": 5, "metres": metres}]
        return [e[5]["dur"] for e in simulate(snap)["events"] if e[1] == "haul" and (e[5] or {}).get("conveyor")]
    short, long = rides(4), rides(40)
    assert short and long
    assert max(short) == pytest.approx(4 / 30, abs=1e-3)  # 4 m at 0.5 m/s = 8 s
    assert max(long) == pytest.approx(40 / 30, abs=1e-3)  # ten times as long


def test_the_run_is_fast_enough():
    import time

    t = time.time()
    run()
    assert time.time() - t < 15
    assert DAY == 1440


def test_the_bottleneck_says_whether_it_really_holds_the_plant_back():
    assert run()["kpis"]["bottleneck"]["holds_back"] is True
    light = build()
    light["orders"] = light["orders"][:1]
    k = simulate(light)["kpis"]
    assert k["bottleneck"]["holds_back"] is False
