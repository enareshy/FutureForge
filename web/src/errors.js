// One place that turns any failure into something a customer can act on.
//
// Both API clients already throw rich errors (`api.js`: Error with status, code,
// details, requestId; `aiApi.js`: AiApiError). `normalizeError` reads either shape
// and returns the same description, so every screen words the same failure the
// same way.
//
//   kind        what happened (see KINDS)
//   severity    "error" | "warning" | "info"
//   title       short headline
//   message     what happened, in plain language
//   action      the next thing the customer can do
//   outcome     was anything saved? "not_saved" | "unknown" | "none" (a read)
//   contactAdmin  true when only an administrator can fix it
//   retryable   safe to offer "Try again": a transient failure of a read-only request
//   code, status, requestId, retryAfter, fields, technical
//
// Server text is only shown for client errors (4xx) and only when it looks like
// something written for people. Server faults (5xx) never show server text, and
// anything resembling SQL, a stack frame, a file path or a credential is dropped.

export const KINDS = [
  "cancelled",
  "timeout",
  "network",
  "unauthenticated",
  "forbidden",
  "not_entitled",
  "entitlement_unverifiable",
  "not_found",
  "conflict",
  "validation",
  "too_large",
  "rate_limited",
  "ai_unavailable",
  "ai_failure",
  "server",
  "unknown",
];

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Text that must never reach a customer, however it got into an error message.
const LEAK_PATTERN = new RegExp(
  [
    "\\b(select|insert|update|delete)\\b[\\s\\S]{0,60}\\b(from|into|set|where)\\b",
    "\\bat\\s+[\\w$.<>/\\\\ -]+\\(",
    "node_modules",
    "[A-Za-z]:\\\\",
    "\\/(home|usr|var|opt|app|srv|etc)\\/",
    "\\b(ECONN\\w+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\\b",
    "bearer\\s+[A-Za-z0-9._~+/=-]{8,}",
    "(password|passwd|secret|api[_-]?key|token)\\s*[=:]",
    "traceback",
    "\\b(psycopg\\w*|asyncpg|sqlalchemy|pg_catalog)\\b",
    "relation \\\"",
    "syntax error at",
    "\\bundefined\\b|\\bNaN\\b|\\[object Object\\]",
  ].join("|"),
  "i"
);

/** The server's own wording if it is safe and useful to show; otherwise null. */
export function safeServerMessage(message) {
  if (typeof message !== "string") return null;
  const text = message.trim();
  if (!text || text.length > 240) return null;
  if (LEAK_PATTERN.test(text)) return null;
  // Bare machine tokens such as "internal_error" are not for people, and neither is the
  // placeholder the clients invent when the server sent no message.
  if (/^[a-z]+(_[a-z]+)+$/.test(text)) return null;
  if (/^request failed \(\d+\)$/i.test(text)) return null;
  return text;
}

function fieldErrorsOf(err) {
  const fields = {};
  const list = err?.details?.errors;
  if (Array.isArray(list)) {
    for (const item of list) {
      const loc = Array.isArray(item?.loc) ? item.loc : [];
      const name = [...loc].reverse().find((part) => typeof part === "string" && part !== "body");
      if (!name || fields[name]) continue;
      const msg = String(item?.msg || "");
      fields[name] = /field required/i.test(msg) ? "This field is required." : humanize(msg);
    }
  }
  const missing = /^Missing required fields?:\s*(.+)$/i.exec(String(err?.message || ""));
  if (missing) {
    for (const name of missing[1].split(",").map((part) => part.trim()).filter(Boolean)) {
      fields[name] = "This field is required.";
    }
  }
  return fields;
}

function humanize(msg) {
  const text = String(msg || "").trim();
  if (!text) return "This value is not valid.";
  const cleaned = text.replace(/^Value error,\s*/i, "");
  return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

function permissionOf(err) {
  const d = err?.details;
  if (d && typeof d.resource === "string" && typeof d.action === "string") {
    const text = `${d.resource}:${d.action}`;
    return LEAK_PATTERN.test(text) ? null : text;
  }
  return null;
}

function technicalLines(err, extra = {}) {
  const lines = [];
  if (err?.status) lines.push(`Status: ${err.status}`);
  if (err?.code) lines.push(`Code: ${err.code}`);
  const permission = permissionOf(err);
  if (permission) lines.push(`Permission: ${permission}`);
  if (err?.requestId) lines.push(`Reference: ${err.requestId}`);
  if (extra.reference) lines.push(`Reference: ${extra.reference}`);
  return lines.join("\n");
}

const ADMIN = "If this keeps happening, contact your administrator and quote the reference.";

/**
 * @param {unknown} err  anything thrown by api.js, aiApi.js or the browser
 * @param {{ method?: string, subject?: string }} [ctx]
 */
export function normalizeError(err, ctx = {}) {
  const status = Number(err?.status ?? 0) || 0;
  const code = typeof err?.code === "string" ? err.code : "";
  const method = String(err?.method || ctx.method || "").toUpperCase();
  const isWrite = method ? !IDEMPOTENT_METHODS.has(method) : false;
  const requestId = typeof err?.requestId === "string" ? err.requestId : undefined;
  const retryAfter = Number(err?.retryAfter ?? err?.details?.retry_after) || undefined;
  const isAi = err?.name === "AiApiError";
  const transientOutcome = isWrite ? "unknown" : "none";
  const failedOutcome = isWrite ? "not_saved" : "none";

  const base = {
    code: code || undefined,
    status: status || undefined,
    requestId,
    retryAfter,
    fields: fieldErrorsOf(err),
    contactAdmin: false,
    retryable: false,
    severity: "error",
    outcome: failedOutcome,
    technical: technicalLines(err),
  };
  const done = (kind, props) => ({ kind, ...base, ...props });

  // The user or the browser stopped it, or it ran out of time.
  if (code === "aborted" || err?.name === "AbortError") {
    if (err?.timedOut) {
      return done("timeout", {
        title: "This is taking too long",
        message: "The request did not finish in time.",
        action: isWrite
          ? "Check whether it went through before trying again."
          : "Try again in a moment.",
        outcome: transientOutcome,
        retryable: !isWrite,
        severity: "warning",
      });
    }
    return done("cancelled", {
      title: "Cancelled",
      message: "The request was cancelled.",
      action: "",
      severity: "info",
      outcome: "none",
    });
  }
  if (code === "timeout" || err?.name === "TimeoutError") {
    return done("timeout", {
      title: "This is taking too long",
      message: "The request did not finish in time.",
      action: isWrite ? "Check whether it went through before trying again." : "Try again in a moment.",
      outcome: transientOutcome,
      retryable: !isWrite,
      severity: "warning",
    });
  }

  // The request never reached a server.
  if (code === "network_error" || (err instanceof TypeError && !status)) {
    const service = isAi ? "the AI service" : "the server";
    return done("network", {
      title: "Can't connect",
      message: `We couldn't reach ${service}.`,
      action: isWrite
        ? "Check your connection. Your change may not have been saved, so check before repeating it."
        : "Check your connection and try again.",
      outcome: transientOutcome,
      retryable: !isWrite,
      severity: "warning",
    });
  }

  if (status === 401) {
    return done("unauthenticated", {
      title: "Please sign in again",
      message: "Your session has ended or you are not signed in.",
      action: "Sign in again to continue. Anything you hadn't saved may need to be re-entered.",
    });
  }
  // The server refused because of the deployment, not the person: the module is not part of the
  // installed edition or has been switched off for the deployment. Say so, rather than blaming
  // the user's permissions. (The feature code is deliberately not shown.)
  if (status === 403 && err?.details?.reason === "feature_not_entitled") {
    return done("not_entitled", {
      title: "Not available in this deployment",
      message: "This module isn't included in your current edition, or it has been turned off for this deployment. It is not a problem with your own permissions.",
      action: "See Edition & features for what is included, or ask your administrator.",
      contactAdmin: true,
    });
  }
  if (status === 503 && err?.details?.reason === "entitlement_unverifiable") {
    return done("entitlement_unverifiable", {
      title: "Can't confirm availability",
      message: "We couldn't confirm whether this module is available in your deployment, so access was held back as a precaution.",
      action: `Try again in a few minutes. ${ADMIN}`,
      severity: "warning",
      retryable: !isWrite,
      outcome: transientOutcome,
      contactAdmin: true,
    });
  }
  if (status === 403) {
    return done("forbidden", {
      title: "Not allowed",
      message: "You don't have permission to do this.",
      action: "Ask your administrator for access if you need it.",
      contactAdmin: true,
    });
  }
  if (status === 404) {
    const specific = safeServerMessage(err?.message);
    return done("not_found", {
      title: "Not found",
      message: specific && !/^request failed/i.test(specific) ? specific : "We couldn't find what you asked for.",
      action: "It may have been deleted, or you may not have access to it. Go back and try again.",
    });
  }
  if (status === 413) {
    return done("too_large", {
      title: "Too large",
      message: "What you sent is too large.",
      action: "Reduce the size (for example a smaller file) and try again.",
    });
  }
  if (status === 429 || code === "rate_limited") {
    return done("rate_limited", {
      title: "Too many requests",
      message: "You're making requests faster than we can accept.",
      action: retryAfter ? `Wait ${retryAfter} second${retryAfter === 1 ? "" : "s"} and try again.` : "Wait a moment and try again.",
      severity: "warning",
      outcome: isWrite ? "not_saved" : "none",
      retryable: !isWrite,
    });
  }
  if (status === 409) {
    const specific = safeServerMessage(err?.message);
    return done("conflict", {
      title: code === "approval_required" ? "Approval needed" : "Can't do that right now",
      message: specific || "This conflicts with the current state.",
      action:
        code === "approval_required"
          ? "Ask the person who can approve it, then try again."
          : "Resolve what is in the way, refresh the page, and try again.",
    });
  }
  if (status === 400 || status === 422 || code === "validation_error") {
    const fields = base.fields;
    const specific = safeServerMessage(err?.message);
    const generic = /^(request validation failed|request failed)/i.test(specific || "");
    return done("validation", {
      title: "Check your input",
      message:
        Object.keys(fields).length && (!specific || generic || /^Missing required fields/i.test(specific))
          ? "Some information is missing or not valid."
          : specific || "Some information is missing or not valid.",
      action: "Correct the highlighted fields and try again. Nothing was saved.",
      outcome: isWrite ? "not_saved" : "none",
    });
  }

  // From here on the fault is on the server side: never show its text.
  if (isAi) {
    if (code === "feature_unavailable") {
      return done("ai_unavailable", {
        title: "Not available",
        message: "This AI feature isn't turned on for your environment.",
        action: "Ask your administrator to enable it.",
        contactAdmin: true,
        outcome: transientOutcome,
      });
    }
    // No AI envelope at all: the gateway/proxy answered because the service did not.
    const gateway = code === "http_error" && status >= 500;
    if (!gateway && (status === 502 || code === "provider_error")) {
      return done("ai_failure", {
        title: "The AI couldn't finish",
        message: "The AI model didn't return a usable result.",
        action: `Try again. ${ADMIN}`,
        retryable: !isWrite,
        outcome: transientOutcome,
        contactAdmin: true,
      });
    }
    if (
      status === 503 ||
      status === 504 ||
      code === "service_unavailable" ||
      code === "database_unavailable" ||
      code === "configuration_error" ||
      (code === "http_error" && status >= 500)
    ) {
      return done("ai_unavailable", {
        title: "The AI service isn't available",
        message: "The AI service can't take requests right now.",
        action: `Try again in a few minutes. ${ADMIN}`,
        retryable: !isWrite,
        outcome: transientOutcome,
        contactAdmin: true,
        severity: "warning",
      });
    }
    if (status >= 500) {
      return done("ai_failure", {
        title: "The AI request failed",
        message: "Something went wrong while processing your AI request.",
        action: `Try again. ${ADMIN}`,
        retryable: !isWrite,
        outcome: transientOutcome,
        contactAdmin: true,
      });
    }
  }
  if (status === 502 || status === 503 || status === 504) {
    return done("server", {
      title: "Temporarily unavailable",
      message: "The service can't take requests right now.",
      action: `Try again in a few minutes. ${ADMIN}`,
      retryable: !isWrite,
      outcome: transientOutcome,
      contactAdmin: true,
      severity: "warning",
    });
  }
  if (status >= 500) {
    return done("server", {
      title: "Something went wrong",
      message: "We hit a problem on our side.",
      action: isWrite
        ? `Your change may not have been saved. Check before trying again. ${ADMIN}`
        : `Try again. ${ADMIN}`,
      retryable: !isWrite,
      outcome: transientOutcome,
      contactAdmin: true,
    });
  }

  const specific = safeServerMessage(err?.message);
  return done("unknown", {
    title: "Something went wrong",
    message: specific || "The request could not be completed.",
    action: "Try again. If it keeps happening, contact your administrator.",
    outcome: isWrite ? "unknown" : "none",
  });
}

/**
 * One line of text for screens that show errors as a string.
 * "<message> <next step> (Reference: <id>)"
 */
export function formatError(err, ctx) {
  const n = normalizeError(err, ctx);
  const text = [n.message, n.action].filter(Boolean).join(" ");
  return n.requestId ? `${text} (Reference: ${n.requestId})` : text;
}

/** An AI answer that found nothing to ground itself on. This is not a failure. */
export const INSUFFICIENT_EVIDENCE = Object.freeze({
  kind: "insufficient_evidence",
  severity: "info",
  title: "Insufficient evidence to answer",
  message:
    "None of the documents you can access support an answer, so none was given and no sources are cited. This is not a system error.",
  action: "Rephrase the question, or ask an administrator to add the relevant documents.",
});

export function isInsufficientEvidence(result) {
  return Boolean(result && (result.insufficient_evidence === true || result.insufficient === true));
}
