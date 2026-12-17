import json
import threading
import time
import urllib.error
import urllib.request

import pytest
from factory import build

from simulator.server import make_server


@pytest.fixture()
def api():
    srv = make_server("127.0.0.1", 0, "secret")
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def call(url, method="GET", body=None, token="secret"):
    req = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(), headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def test_health_needs_no_token_and_runs_need_one(api):
    assert call(api + "/healthz", token="")[0] == 200
    assert call(api + "/runs", "POST", build(days=2), token="wrong")[0] == 401


def test_a_run_reports_progress_and_returns_the_result(api):
    status, body = call(api + "/runs", "POST", build(days=10))
    assert status == 202
    for _ in range(100):
        _s, r = call(f"{api}/runs/{body['id']}")
        if r["status"] != "running":
            break
        time.sleep(0.1)
    assert r["status"] == "done" and r["result"]["kpis"]["orders_finished"] > 0


def test_a_refused_snapshot_says_why(api):
    snap = build(days=2)
    snap["machines"][0]["wc"] = "NOWHERE"
    status, body = call(api + "/simulate", "POST", snap)
    assert status == 422 and "work centre" in body["messages"][0]


def test_a_run_can_be_cancelled(api):
    status, body = call(api + "/runs", "POST", build(days=120, orders=3000))
    assert status == 202
    call(f"{api}/runs/{body['id']}", "DELETE")
    for _ in range(100):
        s, r = call(f"{api}/runs/{body['id']}")
        if s == 404 or r["status"] != "running":
            break
        time.sleep(0.1)
    assert s == 404 or r["status"] == "cancelled"
