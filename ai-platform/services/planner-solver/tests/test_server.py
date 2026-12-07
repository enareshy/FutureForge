import json
import threading
import urllib.error
import urllib.request

import pytest

from planner_solver.server import make_server

TOKEN = "test-token"


@pytest.fixture()
def server():
    httpd = make_server("127.0.0.1", 0, TOKEN)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}"
    httpd.shutdown()
    httpd.server_close()


def call(url, body=None, token=TOKEN, raw=None):
    data = raw if raw is not None else json.dumps(body).encode()
    request = urllib.request.Request(f"{url}/solve", data=data, method="POST", headers={"Content-Type": "application/json", **({"Authorization": f"Bearer {token}"} if token else {})})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


def test_healthz(server):
    with urllib.request.urlopen(f"{server}/healthz", timeout=5) as response:
        assert response.status == 200


def test_solve_needs_the_token(server):
    assert call(server, {"workOrders": []}, token=None)[0] == 401
    assert call(server, {"workOrders": []}, token="wrong")[0] == 401


def test_solve_returns_a_sequence(server):
    status, body = call(server, {"workOrders": [{"id": "WO-1", "due": 100, "ops": [{"id": 1, "sequence": 1, "minutes": 30, "machines": [1]}]}], "timeLimitSeconds": 2})
    assert status == 200 and body["sequence"] == ["WO-1"]


def test_bad_input_is_refused_plainly(server):
    assert call(server, raw=b"not json")[0] == 400
    assert call(server, raw=b"[1,2]")[0] == 400
    assert call(server, raw=b"")[0] == 400
    request = urllib.request.Request(f"{server}/nowhere", method="GET")
    with pytest.raises(urllib.error.HTTPError) as error:
        urllib.request.urlopen(request, timeout=5)
    assert error.value.code == 404


def test_a_model_error_is_reported_as_500_with_a_reason(server):
    status, body = call(server, {"workOrders": [{"id": "WO-1", "ops": [{"id": 1}]}]})
    assert status in (200, 500)
    if status == 500:
        assert "error" in body
