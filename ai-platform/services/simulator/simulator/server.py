"""A small HTTP service around the simulation: POST /runs (bearer token) starts a run, GET /runs/<id> reports progress and the result,
DELETE /runs/<id> cancels it, POST /simulate runs one to the end and answers at once, GET /healthz. Standard library only, beside SimPy."""

from __future__ import annotations

import hmac
import json
import os
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from simulator.engine import Cancelled
from simulator.service import SnapshotError, simulate

MAX_BODY = 40 * 1024 * 1024
KEEP_SECONDS = 600
RUNS: dict[str, dict] = {}
LOCK = threading.Lock()


def read_token() -> str:
    file = os.environ.get("SIMULATOR_TOKEN_FILE")
    if file and Path(file).exists():
        return Path(file).read_text(encoding="utf-8").strip()
    return os.environ.get("SIMULATOR_TOKEN", "").strip()


def _forget_old() -> None:
    now = time.time()
    for rid in [k for k, v in RUNS.items() if v["status"] != "running" and now - v["finished"] > KEEP_SECONDS]:
        RUNS.pop(rid, None)


def start_run(snap: dict) -> str:
    rid = uuid.uuid4().hex[:16]
    run = {"status": "running", "progress": 0.0, "result": None, "error": None, "messages": None, "sim": [], "finished": 0.0}
    with LOCK:
        _forget_old()
        RUNS[rid] = run

    def work() -> None:
        try:
            run["result"] = simulate(snap, lambda p: run.__setitem__("progress", round(p, 4)), run["sim"])
            run["status"] = "done"
            run["progress"] = 1.0
        except Cancelled:
            run["status"] = "cancelled"
        except SnapshotError as exc:
            run["status"], run["messages"], run["error"] = "refused", exc.messages, str(exc)
        except Exception as exc:  # noqa: BLE001 - the caller shows why
            run["status"], run["error"] = "failed", f"{type(exc).__name__}: {exc}"
        run["finished"] = time.time()

    threading.Thread(target=work, daemon=True).start()
    return rid


class Handler(BaseHTTPRequestHandler):
    server_version = "simulator"
    token = ""
    slots = threading.BoundedSemaphore(int(os.environ.get("SIMULATOR_MAX_CONCURRENT", "4")))

    def log_message(self, fmt: str, *args) -> None:
        print(f"{self.address_string()} {fmt % args}", flush=True)

    def _send(self, status: int, body: dict) -> None:
        data = json.dumps(body, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorised(self) -> bool:
        given = self.headers.get("Authorization", "")
        if not self.token or not hmac.compare_digest(given.encode(), f"Bearer {self.token}".encode()):
            self._send(401, {"error": "unauthorised"})
            return False
        return True

    def _body(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_BODY:
            self._send(413 if length > MAX_BODY else 400, {"error": "a JSON body of up to 40 MB is required"})
            return None
        try:
            payload = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            self._send(400, {"error": "the body is not valid JSON"})
            return None
        if not isinstance(payload, dict):
            self._send(400, {"error": "the body must be a JSON object"})
            return None
        return payload

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self._send(200, {"status": "ok"})
            return
        m = re.fullmatch(r"/runs/([0-9a-f]+)", self.path)
        if not m:
            self._send(404, {"error": "not found"})
            return
        if not self._authorised():
            return
        run = RUNS.get(m.group(1))
        if not run:
            self._send(404, {"error": "no such run"})
            return
        body = {"status": run["status"], "progress": run["progress"], "error": run["error"], "messages": run["messages"]}
        if run["status"] == "done":
            body["result"] = run["result"]
        self._send(200, body)

    def do_DELETE(self) -> None:
        m = re.fullmatch(r"/runs/([0-9a-f]+)", self.path)
        if not m:
            self._send(404, {"error": "not found"})
            return
        if not self._authorised():
            return
        run = RUNS.get(m.group(1))
        if not run:
            self._send(404, {"error": "no such run"})
            return
        for sim in run["sim"]:
            sim.cancel()
        if run["status"] != "running":
            RUNS.pop(m.group(1), None)
        self._send(200, {"status": "cancelling" if run["status"] == "running" else run["status"]})

    def do_POST(self) -> None:
        if self.path not in ("/runs", "/simulate"):
            self._send(404, {"error": "not found"})
            return
        if not self._authorised():
            return
        payload = self._body()
        if payload is None:
            return
        if not self.slots.acquire(blocking=False):
            self._send(503, {"error": "busy: too many simulations at once"})
            return
        try:
            if self.path == "/runs":
                rid = start_run(payload)
                threading.Thread(target=self._release_when_done, args=(rid,), daemon=True).start()
                self._send(202, {"id": rid})
                return
            self._send(200, simulate(payload))
            self.slots.release()
        except SnapshotError as exc:
            self.slots.release()
            self._send(422, {"error": str(exc), "messages": exc.messages})
        except Exception as exc:  # noqa: BLE001
            self.slots.release()
            self._send(500, {"error": f"{type(exc).__name__}: {exc}"})

    def _release_when_done(self, rid: str) -> None:
        run = RUNS.get(rid)
        while run and run["status"] == "running":
            time.sleep(0.2)
        self.slots.release()


def make_server(host: str, port: int, token: str) -> ThreadingHTTPServer:
    Handler.token = token
    return ThreadingHTTPServer((host, port), Handler)


def main() -> None:
    token = read_token()
    if not token:
        print("SIMULATOR_TOKEN is not set: every request will be refused", flush=True)
    server = make_server("0.0.0.0", int(os.environ.get("PORT", "8080")), token)
    print("simulator listening", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
