import { describe, expect, it } from "vitest";
import {
  INSUFFICIENT_EVIDENCE,
  formatError,
  isInsufficientEvidence,
  normalizeError,
  safeServerMessage,
} from "./errors.js";

const http = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const ai = (status, code, message, requestId, extra = {}) =>
  Object.assign(new Error(message), { name: "AiApiError", status, code, requestId, ...extra });

describe("status to kind, message and next action", () => {
  it.each([
    [401, "unauthenticated", /session has ended/, /Sign in again/],
    [403, "forbidden", /don't have permission/, /Ask your administrator/],
    [404, "not_found", /couldn't find/, /deleted|access/],
    [409, "conflict", /conflicts with the current state/, /Resolve|refresh/],
    [413, "too_large", /too large/, /smaller|Reduce/],
    [429, "rate_limited", /faster than we can accept/, /Wait a moment/],
    [500, "server", /problem on our side/, /contact your administrator/],
    [503, "server", /can't take requests/, /few minutes/],
  ])("%i is %s", (status, kind, message, action) => {
    const n = normalizeError(http(status, `Request failed (${status})`, { method: "GET" }));
    expect(n.kind).toBe(kind);
    expect(n.message).toMatch(message);
    expect(n.action).toMatch(action);
    expect(n.title).toBeTruthy();
  });

  it("uses a calm severity for transient problems and error for real ones", () => {
    expect(normalizeError(http(500, "x")).severity).toBe("error");
    expect(normalizeError(http(503, "x")).severity).toBe("warning");
    expect(normalizeError(http(429, "x")).severity).toBe("warning");
    expect(normalizeError(http(403, "x")).severity).toBe("error");
  });

  it("tells the user to wait for as long as the server asked", () => {
    expect(normalizeError(http(429, "x", { retryAfter: 7 })).action).toBe("Wait 7 seconds and try again.");
    expect(normalizeError(http(429, "x", { retryAfter: 1 })).action).toBe("Wait 1 second and try again.");
  });

  it("flags administrator involvement only where an administrator is needed", () => {
    expect(normalizeError(http(403, "Forbidden")).contactAdmin).toBe(true);
    expect(normalizeError(http(500, "x")).contactAdmin).toBe(true);
    expect(normalizeError(http(404, "Group not found")).contactAdmin).toBe(false);
    expect(normalizeError(http(400, "bad")).contactAdmin).toBe(false);
  });

  it("explains an approval requirement as such, not as a conflict", () => {
    const n = normalizeError(ai(409, "approval_required", "Approval is required"));
    expect(n.title).toBe("Approval needed");
    expect(n.action).toMatch(/approve/);
  });
});

describe("network, timeout and cancellation", () => {
  it("separates 'cannot reach the server' from an HTTP error", () => {
    const n = normalizeError(Object.assign(new Error("Network request failed"), { status: 0, code: "network_error", method: "GET" }));
    expect(n.kind).toBe("network");
    expect(n.message).toMatch(/couldn't reach the server/);
    expect(n.retryable).toBe(true);
  });

  it("recognises a raw fetch TypeError", () => {
    expect(normalizeError(new TypeError("Failed to fetch")).kind).toBe("network");
  });

  it("names the AI service when the AI client could not reach it", () => {
    const n = normalizeError(ai(0, "network_error", "Could not reach the AI service"));
    expect(n.message).toMatch(/AI service/);
  });

  it("treats our own timeout as a timeout, and a user cancel as a quiet cancel", () => {
    const timedOut = normalizeError(ai(0, "aborted", "Request was cancelled or timed out", undefined, { timedOut: true }));
    expect(timedOut.kind).toBe("timeout");
    expect(timedOut.message).toMatch(/did not finish in time/);
    const cancelled = normalizeError(ai(0, "aborted", "Request was cancelled or timed out"));
    expect(cancelled.kind).toBe("cancelled");
    expect(cancelled.severity).toBe("info");
    expect(cancelled.action).toBe("");
  });
});

describe("was my data saved? and is a retry safe?", () => {
  it("says a rejected write saved nothing", () => {
    expect(normalizeError(http(400, "Missing required fields: name", { method: "POST" })).outcome).toBe("not_saved");
    expect(normalizeError(http(403, "Forbidden", { method: "DELETE" })).outcome).toBe("not_saved");
  });

  it("does not claim a write failed or succeeded when the outcome is unknown", () => {
    for (const err of [
      http(500, "x", { method: "POST" }),
      http(503, "x", { method: "PUT" }),
      Object.assign(new Error("n"), { status: 0, code: "network_error", method: "POST" }),
    ]) {
      expect(normalizeError(err).outcome).toBe("unknown");
    }
  });

  it("reads have no 'saved' question at all", () => {
    expect(normalizeError(http(500, "x", { method: "GET" })).outcome).toBe("none");
  });

  it("only offers a retry for transient failures of read-only requests", () => {
    expect(normalizeError(http(503, "x", { method: "GET" })).retryable).toBe(true);
    expect(normalizeError(http(500, "x", { method: "GET" })).retryable).toBe(true);
    expect(normalizeError(http(500, "x", { method: "POST" })).retryable).toBe(false);
    expect(normalizeError(http(429, "x", { method: "DELETE" })).retryable).toBe(false);
    expect(normalizeError(http(403, "x", { method: "GET" })).retryable).toBe(false);
    expect(normalizeError(http(400, "x", { method: "GET" })).retryable).toBe(false);
  });
});

describe("validation", () => {
  it("turns the Node 'Missing required fields' message into per-field errors", () => {
    const n = normalizeError(http(400, "Missing required fields: name, code", { method: "POST" }));
    expect(n.kind).toBe("validation");
    expect(n.fields).toEqual({ name: "This field is required.", code: "This field is required." });
    expect(n.message).toBe("Some information is missing or not valid.");
    expect(n.action).toMatch(/Nothing was saved/);
  });

  it("turns the AI validation envelope into per-field errors without exposing input", () => {
    const err = ai(422, "validation_error", "Request validation failed", "r-1", {
      details: {
        errors: [
          { loc: ["body", "limit"], msg: "Input should be a valid integer", type: "int_parsing" },
          { loc: ["body", "query"], msg: "Field required", type: "missing" },
        ],
      },
    });
    const n = normalizeError(err);
    expect(n.fields.limit).toBe("Input should be a valid integer.");
    expect(n.fields.query).toBe("This field is required.");
    expect(n.requestId).toBe("r-1");
  });

  it("keeps a specific, safe server message for a business-rule validation", () => {
    const n = normalizeError(http(400, "Company cannot be placed under company", { method: "POST" }));
    expect(n.message).toBe("Company cannot be placed under company");
  });
});

describe("AI-specific failures", () => {
  it("distinguishes 'AI service unavailable' from 'the AI failed to finish'", () => {
    const down = normalizeError(ai(503, "service_unavailable", "x"));
    expect(down.kind).toBe("ai_unavailable");
    expect(down.title).toMatch(/isn't available/);
    const failed = normalizeError(ai(502, "provider_error", "chat completion failed"));
    expect(failed.kind).toBe("ai_failure");
    expect(failed.title).toMatch(/couldn't finish/);
  });

  it("treats a gateway/proxy failure (no AI envelope) as the AI service being down", () => {
    expect(normalizeError(ai(502, "http_error", "Request failed (502)")).kind).toBe("ai_unavailable");
    expect(normalizeError(ai(500, "http_error", "Request failed (500)")).kind).toBe("ai_unavailable");
  });

  it("explains a disabled feature and sends the user to an administrator", () => {
    const n = normalizeError(ai(503, "feature_unavailable", "x"));
    expect(n.message).toMatch(/isn't turned on/);
    expect(n.contactAdmin).toBe(true);
  });

  it("carries the AI request id through to the customer", () => {
    const n = normalizeError(ai(502, "provider_error", "x", "req-42"));
    expect(n.requestId).toBe("req-42");
    expect(formatError(ai(502, "provider_error", "x", "req-42"))).toMatch(/\(Reference: req-42\)$/);
    expect(n.technical).toMatch(/Reference: req-42/);
    expect(n.technical).toMatch(/Code: provider_error/);
  });

  it("insufficient evidence is information, not an error", () => {
    expect(INSUFFICIENT_EVIDENCE.severity).toBe("info");
    expect(INSUFFICIENT_EVIDENCE.kind).toBe("insufficient_evidence");
    expect(isInsufficientEvidence({ insufficient_evidence: true })).toBe(true);
    expect(isInsufficientEvidence({ insufficient_evidence: false })).toBe(false);
    expect(isInsufficientEvidence(null)).toBe(false);
    expect(INSUFFICIENT_EVIDENCE.message).toMatch(/not a system error/);
  });
});

describe("information disclosure", () => {
  const leaks = [
    "SELECT * FROM users WHERE id = 4",
    "connect ECONNREFUSED 10.0.0.5:5432",
    "TypeError: x is not a function at Object.run (C:\\app\\server\\x.js:10:5)",
    "ENOENT /home/app/config/secrets.yml",
    "Bearer eyJhbGciOiJIUzI1NiJ9.abc.def",
    "password=hunter2",
    'relation "users" does not exist',
    "psycopg2.errors.UndefinedTable",
    "internal_error",
    "x".repeat(500),
  ];

  it.each(leaks)("never shows %s from a 5xx", (text) => {
    const n = normalizeError(http(500, text, { method: "GET" }));
    expect(JSON.stringify(n)).not.toContain(text.slice(0, 20));
    expect(formatError(http(500, text))).not.toContain(text.slice(0, 20));
  });

  it.each(leaks)("drops a 4xx message that looks technical: %s", (text) => {
    expect(safeServerMessage(text)).toBeNull();
    const n = normalizeError(http(409, text));
    expect(n.message).toBe("This conflicts with the current state.");
  });

  it("keeps ordinary human messages", () => {
    expect(safeServerMessage("Cannot delete Pump plant: 2 users")).toBe("Cannot delete Pump plant: 2 users");
    expect(safeServerMessage("Account is not active")).toBe("Account is not active");
  });

  it("never puts server-supplied details in the visible text, only permission names in the technical block", () => {
    const n = normalizeError(
      http(403, "Forbidden", { details: { resource: "iam.users", action: "delete", reason: "secret-reason-xyz" } })
    );
    expect(n.technical).toMatch(/Permission: iam\.users:delete/);
    expect(n.technical).not.toMatch(/secret-reason-xyz/);
    expect(n.message + n.action).not.toMatch(/secret-reason-xyz/);
  });

  it("copes with anything being thrown", () => {
    for (const value of [undefined, null, "boom", 42, {}, []]) {
      const n = normalizeError(value);
      expect(n.title).toBeTruthy();
      expect(n.message).toBeTruthy();
    }
  });
});

describe("entitlement refusals are not described as permission problems", () => {
  it("403 feature_not_entitled says the deployment is the cause and hides the feature code", () => {
    const n = normalizeError(http(403, "Feature 'bom' is not enabled for this deployment", { details: { feature: "bom", reason: "feature_not_entitled" }, method: "GET" }));
    expect(n.kind).toBe("not_entitled");
    expect(n.message).toMatch(/edition|turned off/);
    expect(n.message).toMatch(/not a problem with your own permissions/);
    expect(JSON.stringify(n)).not.toMatch(/'bom'|feature_not_entitled/);
    expect(n.retryable).toBe(false);
  });

  it("a plain 403 stays a permission problem", () => {
    expect(normalizeError(http(403, "Forbidden", { details: { resource: "iam.bom", action: "read" } })).kind).toBe("forbidden");
  });

  it("503 entitlement_unverifiable says availability could not be confirmed", () => {
    const n = normalizeError(http(503, "The entitlement for 'bom' could not be verified", { details: { reason: "entitlement_unverifiable" }, method: "GET" }));
    expect(n.kind).toBe("entitlement_unverifiable");
    expect(n.message).toMatch(/couldn't confirm/);
    expect(JSON.stringify(n)).not.toMatch(/'bom'/);
  });
});
