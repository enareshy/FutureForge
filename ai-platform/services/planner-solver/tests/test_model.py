from planner_solver.model import solve

SWITCH = [{"nodeId": None, "from": "A", "to": "B", "minutes": 30}, {"nodeId": None, "from": "B", "to": "A", "minutes": 30}]


def op(oid, minutes, machines=(1,), group="", sequence=1, release=0, node=1):
    return {"id": oid, "sequence": sequence, "minutes": minutes, "machines": list(machines), "group": group, "release": release, "nodeId": node}


def wo(wid, ops, due=None):
    return {"id": wid, "due": due, "ops": ops}


def switches(sequence, groups):
    order = [groups[w] for w in sequence]
    return sum(1 for a, b in zip(order, order[1:]) if a != b)


def test_nothing_to_do():
    assert solve({"workOrders": []})["sequence"] == []


def test_alternating_setup_groups_are_grouped_to_save_changeovers():
    groups = {f"WO-{n}": "A" if n % 2 else "B" for n in range(1, 7)}
    orders = [wo(w, [op(i, 60, group=g)], due=10000) for i, (w, g) in enumerate(groups.items(), start=1)]
    out = solve({"workOrders": orders, "changeovers": SWITCH, "timeLimitSeconds": 5, "seed": 3})
    assert out["status"] in ("OPTIMAL", "FEASIBLE")
    assert switches(out["sequence"], groups) <= 1
    assert sorted(out["sequence"]) == sorted(groups)


def test_an_urgent_order_goes_first_even_if_it_costs_a_changeover():
    orders = [wo("WO-1", [op(1, 60, group="A")], due=10000), wo("WO-2", [op(2, 60, group="B")], due=70), wo("WO-3", [op(3, 60, group="A")], due=10000)]
    out = solve({"workOrders": orders, "changeovers": SWITCH, "timeLimitSeconds": 3})
    assert out["sequence"][0] == "WO-2"
    assert out["operations"]["2"]["end"] <= 70


def test_two_machines_are_used_in_parallel_and_the_machine_is_reported():
    orders = [wo("WO-1", [op(1, 100, machines=(1, 2))], due=100), wo("WO-2", [op(2, 100, machines=(1, 2))], due=100)]
    out = solve({"workOrders": orders, "timeLimitSeconds": 3})
    assert {out["operations"]["1"]["machine"], out["operations"]["2"]["machine"]} == {"1", "2"}
    assert out["objective"] <= 1  # nothing late (the makespan counts a hundredth)


def test_operations_of_one_work_order_keep_their_order_and_release_times_hold():
    orders = [wo("WO-1", [op(1, 50, sequence=1, release=20), op(2, 50, machines=(2,), sequence=2)], due=500)]
    out = solve({"workOrders": orders, "timeLimitSeconds": 3})
    first, second = out["operations"]["1"], out["operations"]["2"]
    assert first["start"] >= 20 and second["start"] >= first["end"]


def test_what_is_already_booked_on_a_machine_is_avoided():
    orders = [wo("WO-1", [op(1, 50, machines=(1, 2))], due=60)]
    out = solve({"workOrders": orders, "busy": {"1": [[0, 200]]}, "timeLimitSeconds": 3})
    assert out["operations"]["1"]["machine"] == "2"
    kept = solve({"workOrders": [wo("WO-1", [op(1, 50, machines=(1,))], due=400)], "busy": {"1": [[0, 200]]}, "timeLimitSeconds": 3})
    assert kept["operations"]["1"]["start"] >= 200


def test_an_operation_with_no_machine_is_placed_without_one():
    out = solve({"workOrders": [wo("WO-1", [op(1, 40, machines=())], due=100)], "timeLimitSeconds": 2})
    assert out["operations"]["1"]["machine"] is None
    assert out["operations"]["1"]["end"] - out["operations"]["1"]["start"] == 40


def test_the_work_centres_own_changeover_beats_the_default():
    rows = [{"nodeId": None, "from": "A", "to": "B", "minutes": 5}, {"nodeId": 9, "from": "A", "to": "B", "minutes": 90}]
    orders = [wo("WO-1", [op(1, 60, group="A", node=9)], due=100000), wo("WO-2", [op(2, 60, group="B", node=9)], due=100000)]
    out = solve({"workOrders": orders, "changeovers": rows, "timeLimitSeconds": 3})
    ordered = sorted(out["operations"].values(), key=lambda o: o["start"])
    gap = ordered[1]["start"] - ordered[0]["end"]
    first = next(w for w, o in out["operations"].items() if o is ordered[0])
    assert (first == "2") or gap >= 90, "B first needs B-to-A (0 in this matrix); A first needs the work centre's 90 minutes"


def test_overlapping_bookings_and_bookings_on_unused_resources_do_not_make_it_infeasible():
    orders = [wo("WO-1", [op(1, 50, machines=(1,))], due=1000)]
    busy = {"1": [[0, 100], [50, 150]], "9": [[0, 100], [10, 20]]}
    out = solve({"workOrders": orders, "busy": busy, "timeLimitSeconds": 3})
    assert out["status"] in ("OPTIMAL", "FEASIBLE")
    assert out["operations"]["1"]["start"] >= 150


def test_a_fractional_or_missing_weight_is_not_an_error():
    orders = [wo("WO-1", [op(1, 50)], due=10)]
    out = solve({"workOrders": orders, "weights": {"changeover": 0.5, "lateness": None}, "timeLimitSeconds": 3})
    assert out["status"] in ("OPTIMAL", "FEASIBLE")
