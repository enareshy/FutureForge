import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, setToken } from "./api.js";
import { AiApiError, aiApi, streamChat, uploadDocument } from "./aiApi.js";
import { normalizeError } from "./errors.js";

function json(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe("enterprise API client errors", () => {
  it("still returns data on success", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ ok: 1 })));
    await expect(api("/api/x")).resolves.toEqual({ ok: 1 });
  });

  it("keeps message, status and details, and adds code, reference and method", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json({ error: "Forbidden", details: { resource: "iam.users" }, code: "forbidden", request_id: "req-5" }, { status: 403 })
      )
    );
    const err = await api("/api/users/1", { method: "DELETE" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    // a bare "Forbidden" is put in words: which right is missing and who can give it
    expect(err.message).toBe("You do not have the right to use users. Ask your administrator to give your role this right.");
    expect(err.status).toBe(403);
    expect(err.details).toEqual({ resource: "iam.users" });
    expect(err.code).toBe("forbidden");
    expect(err.requestId).toBe("req-5");
    expect(err.method).toBe("DELETE");
    expect(normalizeError(err).kind).toBe("forbidden");
  });

  it("falls back to the X-Request-Id header when the body has no reference", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error: "x" }, { status: 500, headers: { "x-request-id": "hdr-1" } })));
    const err = await api("/api/x").catch((e) => e);
    expect(err.requestId).toBe("hdr-1");
  });

  it("reads Retry-After on a rate limit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ error: "Too many requests", code: "rate_limited" }, { status: 429, headers: { "retry-after": "12" } }))
    );
    const err = await api("/api/x").catch((e) => e);
    expect(err.retryAfter).toBe(12);
    expect(normalizeError(err).action).toBe("Wait 12 seconds and try again.");
  });

  it("does not surface a non-JSON error body (such as a proxy's HTML page)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>502 Bad Gateway nginx/1.2</html>", { status: 502 })));
    const err = await api("/api/x").catch((e) => e);
    expect(err.message).toBe("Request failed (502)");
    expect(JSON.stringify(normalizeError(err))).not.toMatch(/nginx|html/i);
  });

  it("reports a failure to reach the server as a network error, with no automatic retry", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const err = await api("/api/x", { method: "POST", body: { a: 1 } }).catch((e) => e);
    expect(err.code).toBe("network_error");
    expect(err.status).toBe(0);
    expect(err.method).toBe("POST");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const n = normalizeError(err);
    expect(n.kind).toBe("network");
    expect(n.retryable).toBe(false);
    expect(n.outcome).toBe("unknown");
  });

  it("does not retry a failed write on its own", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ error: "Internal server error" }, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    await api("/api/things", { method: "POST", body: { a: 1 } }).catch(() => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still sends the session token", async () => {
    setToken("tok");
    const fetchMock = vi.fn().mockResolvedValue(json({}));
    vi.stubGlobal("fetch", fetchMock);
    await api("/api/x");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer tok");
  });
});

describe("AI client errors", () => {
  const hanging = () => (_url, opts) =>
    new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });

  it("keeps the 'aborted' code for a timeout (existing behaviour) and flags it as a timeout", async () => {
    vi.stubGlobal("fetch", hanging());
    const err = await aiApi("/health", { timeoutMs: 10 }).catch((e) => e);
    expect(err).toBeInstanceOf(AiApiError);
    expect(err.code).toBe("aborted");
    expect(err.timedOut).toBe(true);
    expect(normalizeError(err).kind).toBe("timeout");
  });

  it("does not call a user cancellation a timeout", async () => {
    vi.stubGlobal("fetch", hanging());
    const controller = new AbortController();
    const pending = aiApi("/health", { signal: controller.signal, timeoutMs: 5000 }).catch((e) => e);
    controller.abort();
    const err = await pending;
    expect(err.code).toBe("aborted");
    expect(err.timedOut).toBe(false);
    expect(normalizeError(err).kind).toBe("cancelled");
  });

  it("reports an unreachable AI service as a network error instead of a raw TypeError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    for (const call of [
      () => aiApi("/health"),
      () => uploadDocument(1, new File(["x"], "x.txt")),
      () => streamChat({ messages: [] }),
    ]) {
      const err = await call().catch((e) => e);
      expect(err).toBeInstanceOf(AiApiError);
      expect(err.code).toBe("network_error");
      expect(normalizeError(err).message).toMatch(/AI service/);
    }
  });

  it("carries the request id and Retry-After from the AI envelope", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json({ error: { code: "rate_limited", message: "slow down", request_id: "ai-77" } }, { status: 429, headers: { "retry-after": "5" } })
      )
    );
    const err = await aiApi("/rag/query", { method: "POST", body: {} }).catch((e) => e);
    expect(err.requestId).toBe("ai-77");
    expect(err.retryAfter).toBe(5);
    expect(normalizeError(err).kind).toBe("rate_limited");
  });

  it("falls back to the response header for the request id on non-envelope failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("upstream down", { status: 502, headers: { "x-request-id": "gw-1" } })));
    const err = await aiApi("/health").catch((e) => e);
    expect(err.requestId).toBe("gw-1");
    expect(normalizeError(err).kind).toBe("ai_unavailable");
  });

  it("keeps the request id on a streaming failure response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ error: { code: "provider_error", message: "failed", request_id: "st-1" } }, { status: 502 }))
    );
    const err = await streamChat({ messages: [] }).catch((e) => e);
    expect(err.requestId).toBe("st-1");
  });
});
