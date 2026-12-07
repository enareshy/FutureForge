"""A small HTTP service around the sequencing model: POST /solve with a bearer token, GET /healthz. Standard library only, beside OR-tools."""

from __future__ import annotations

import hmac
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from planner_solver.model import solve

MAX_BODY = 25 * 1024 * 1024


def read_token() -> str:
    file = os.environ.get("PLANNER_SOLVER_TOKEN_FILE")
    if file and Path(file).exists():
        return Path(file).read_text(encoding="utf-8").strip()
    return os.environ.get("PLANNER_SOLVER_TOKEN", "").strip()


class Handler(BaseHTTPRequestHandler):
    server_version = "planner-solver"
    token = ""
    slots = threading.BoundedSemaphore(int(os.environ.get("PLANNER_SOLVER_MAX_CONCURRENT", "2")))

    def log_message(self, fmt: str, *args) -> None:  # one line per request, no payload
        print(f"{self.address_string()} {fmt % args}", flush=True)

    def _send(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self._send(200, {"status": "ok"})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        if self.path != "/solve":
            self._send(404, {"error": "not found"})
            return
        given = self.headers.get("Authorization", "")
        if not self.token or not hmac.compare_digest(given.encode(), f"Bearer {self.token}".encode()):
            self._send(401, {"error": "unauthorised"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_BODY:
            self._send(413 if length > MAX_BODY else 400, {"error": "a JSON body of up to 25 MB is required"})
            return
        try:
            payload = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            self._send(400, {"error": "the body is not valid JSON"})
            return
        if not isinstance(payload, dict):
            self._send(400, {"error": "the body must be a JSON object"})
            return
        if not self.slots.acquire(blocking=False):
            self._send(503, {"error": "busy: too many solves at once"})
            return
        try:
            self._send(200, solve(payload))
        except Exception as exc:  # the caller falls back to its own optimiser; say why
            self._send(500, {"error": f"{type(exc).__name__}: {exc}"})
        finally:
            self.slots.release()


def make_server(host: str, port: int, token: str) -> ThreadingHTTPServer:
    handler = type("BoundHandler", (Handler,), {"token": token})
    return ThreadingHTTPServer((host, port), handler)


def main() -> None:
    token = read_token()
    if not token:
        raise SystemExit("PLANNER_SOLVER_TOKEN or PLANNER_SOLVER_TOKEN_FILE is required")
    port = int(os.environ.get("PLANNER_SOLVER_PORT", "8080"))
    print(f"planner-solver listening on :{port}", flush=True)
    make_server("0.0.0.0", port, token).serve_forever()  # noqa: S104 - bound inside the container network


if __name__ == "__main__":
    main()
