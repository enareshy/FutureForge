// Per-tenant fairness for the API: one tenant's burst must not starve the others in the same cell.
//
// Two limits per tenant, applied after the caller is authenticated (so the tenant is known):
//   - a request rate (token bucket: `ratePerMinute` refill, `burst` capacity), and
//   - a number of requests in flight (`maxInFlight`), which is also the tenant's share of the database connections
//     (every request in flight holds at most one connection, so this bounds the pool a single tenant can occupy).
// Both are counted per process. With N replicas a tenant can use up to N times the figure, so set it to the wanted
// total divided by the replica count (docs/TENANT_FAIRNESS.md).
//
//   HELIX_TENANT_RATE_PER_MINUTE   default 3000; 0 turns the rate limit off
//   HELIX_TENANT_BURST             default one tenth of the rate (at least 50)
//   HELIX_TENANT_MAX_INFLIGHT      default 64; 0 turns the in-flight limit off
//   HELIX_TENANT_LIMITS            JSON overrides by tenant id: {"12":{"ratePerMinute":600,"burst":100,"maxInFlight":10}}
//   HELIX_ROUTE_LIMITS             JSON limits per API module for EACH tenant, so a tenant's heavy area cannot use up its allowance for
//                                  the rest: {"v1/standards-exchange":{"ratePerMinute":120,"maxInFlight":4}}. The key is the module label
//                                  of /metrics (`v1/bom`, `v1/mes-core`, `reporting`). A tenant can override one in HELIX_TENANT_LIMITS
//                                  under "routes". A route with no entry has no route limit (the tenant limits still apply).
//
// The IP limiter in app.js stays: it is the backstop for unauthenticated traffic and for one noisy address.

import { HttpError } from "../validation.js";
import { moduleOf } from "./metrics.js";

const DEFAULT_RATE = 3000;
const DEFAULT_MAX_INFLIGHT = 64;
const MAX_TRACKED_TENANTS = 5000;

function whole(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function refusal(message, code, retryAfterSeconds) {
  const err = new HttpError(429, message);
  err.code = code; // the error handler copies this into the body
  err.retryAfterSeconds = retryAfterSeconds; // ...and into the Retry-After header
  return err;
}

/**
 * The blunt per-IP backstop in front of the whole API (before sign-in). Many users share one address behind a customer's
 * office NAT or a gateway, so the cluster profiles raise it; the per-tenant limits above are the real fairness control.
 * HELIX_API_RATE_PER_IP_PER_MINUTE: a positive whole number; anything else keeps the default of 300.
 */
export const DEFAULT_IP_LIMIT_PER_MINUTE = 300;
export function readIpLimit(env = process.env) {
  const n = Number(env.HELIX_API_RATE_PER_IP_PER_MINUTE);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_IP_LIMIT_PER_MINUTE;
}

export function readLimits(env = process.env) {
  const ratePerMinute = whole(env.HELIX_TENANT_RATE_PER_MINUTE, DEFAULT_RATE);
  const burst = whole(env.HELIX_TENANT_BURST, Math.max(50, Math.floor(ratePerMinute / 10)));
  const maxInFlight = whole(env.HELIX_TENANT_MAX_INFLIGHT, DEFAULT_MAX_INFLIGHT);
  let overrides = {};
  const raw = String(env.HELIX_TENANT_LIMITS || "").trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) overrides = parsed;
      else throw new Error("not an object");
    } catch (err) {
      throw new Error(`HELIX_TENANT_LIMITS must be a JSON object keyed by tenant id (${err.message})`);
    }
  }
  const routes = readRouteLimits(env.HELIX_ROUTE_LIMITS);
  return { ratePerMinute, burst, maxInFlight, overrides, routes };
}

function readRouteLimits(raw) {
  const text = String(raw || "").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
  } catch (err) {
    throw new Error(`HELIX_ROUTE_LIMITS must be a JSON object keyed by module label (${err.message})`);
  }
  const out = {};
  for (const [route, own] of Object.entries(parsed)) out[route] = normalizeRoute(own);
  return out;
}

function normalizeRoute(own) {
  const ratePerMinute = whole(own?.ratePerMinute, 0);
  return { ratePerMinute, burst: whole(own?.burst, Math.max(5, Math.floor(ratePerMinute / 10))), maxInFlight: whole(own?.maxInFlight, 0) };
}

export function createFairness({ env = process.env, now = () => Date.now() } = {}) {
  const limits = readLimits(env);
  const tenants = new Map(); // tenant id -> state, insertion-ordered so the oldest idle entry is evicted first
  const routeStates = new Map(); // "tenant|route" -> state of one tenant in one API module

  function limitsFor(tenantId) {
    const own = limits.overrides[String(tenantId)] || {};
    const ratePerMinute = whole(own.ratePerMinute, limits.ratePerMinute);
    return {
      ratePerMinute,
      burst: whole(own.burst, own.ratePerMinute !== undefined ? Math.max(50, Math.floor(ratePerMinute / 10)) : limits.burst),
      maxInFlight: whole(own.maxInFlight, limits.maxInFlight),
    };
  }

  // The limit one tenant has on one API module: its own override, else the cell's, else none.
  function routeLimitFor(tenantId, route) {
    if (!route) return null;
    const own = limits.overrides[String(tenantId)]?.routes?.[route];
    const found = own !== undefined ? normalizeRoute(own) : limits.routes[route];
    return found && (found.ratePerMinute > 0 || found.maxInFlight > 0) ? found : null;
  }

  function routeStateFor(tenantId, route, at, burst) {
    const key = `${tenantId}|${route}`;
    let state = routeStates.get(key);
    if (!state) {
      if (routeStates.size >= MAX_TRACKED_TENANTS * 4) {
        for (const [candidateKey, candidate] of routeStates) {
          if (candidate.inFlight === 0) {
            routeStates.delete(candidateKey);
            break;
          }
        }
      }
      state = { tenantId, route, tokens: burst, refilledAt: at, inFlight: 0, admitted: 0, throttledRate: 0, throttledInFlight: 0 };
      routeStates.set(key, state);
    }
    return state;
  }

  function stateFor(tenantId, at) {
    let state = tenants.get(tenantId);
    if (!state) {
      if (tenants.size >= MAX_TRACKED_TENANTS) {
        for (const [key, candidate] of tenants) {
          if (candidate.inFlight === 0) {
            tenants.delete(key);
            break;
          }
        }
      }
      const own = limitsFor(tenantId);
      state = {
        tokens: own.burst,
        refilledAt: at,
        inFlight: 0,
        peakInFlight: 0,
        admitted: 0,
        throttledRate: 0,
        throttledInFlight: 0,
        lastSeenAt: at,
      };
      tenants.set(tenantId, state);
    }
    return state;
  }

  // Returns a function that must be called exactly once when the request ends. Throws 429 when the tenant is over a limit.
  function admit(tenantId, route = null) {
    if (tenantId === null || tenantId === undefined) return () => {}; // platform-level request, not a tenant's
    const at = now();
    const own = limitsFor(tenantId);
    const state = stateFor(tenantId, at);
    state.lastSeenAt = at;

    if (own.ratePerMinute > 0) {
      const perMs = own.ratePerMinute / 60000;
      state.tokens = Math.min(own.burst, state.tokens + (at - state.refilledAt) * perMs);
      state.refilledAt = at;
      if (state.tokens < 1) {
        state.throttledRate += 1;
        const retryAfter = Math.max(1, Math.ceil((1 - state.tokens) / perMs / 1000));
        throw refusal("This tenant is sending requests faster than its allowance. Try again shortly.", "tenant_rate_limited", retryAfter);
      }
    }
    if (own.maxInFlight > 0 && state.inFlight >= own.maxInFlight) {
      state.throttledInFlight += 1;
      throw refusal("This tenant has too many requests running at once. Try again shortly.", "tenant_busy", 1);
    }

    // One API module can be held to less than the tenant's whole allowance. It is checked after the tenant's own limits and, when it
    // refuses, takes nothing from them, so a tenant hammering one heavy area does not use up what it needs for the others.
    const routeLimit = routeLimitFor(tenantId, route);
    let routeState = null;
    if (routeLimit) {
      routeState = routeStateFor(tenantId, route, at, routeLimit.burst);
      if (routeLimit.ratePerMinute > 0) {
        const perMs = routeLimit.ratePerMinute / 60000;
        routeState.tokens = Math.min(routeLimit.burst, routeState.tokens + (at - routeState.refilledAt) * perMs);
        routeState.refilledAt = at;
        if (routeState.tokens < 1) {
          routeState.throttledRate += 1;
          throw refusal(`This tenant is using ${route} faster than its allowance for it. Try again shortly.`, "tenant_route_limited", Math.max(1, Math.ceil((1 - routeState.tokens) / perMs / 1000)));
        }
      }
      if (routeLimit.maxInFlight > 0 && routeState.inFlight >= routeLimit.maxInFlight) {
        routeState.throttledInFlight += 1;
        throw refusal(`This tenant has too many ${route} requests running at once. Try again shortly.`, "tenant_route_busy", 1);
      }
      if (routeLimit.ratePerMinute > 0) routeState.tokens -= 1;
      routeState.inFlight += 1;
      routeState.admitted += 1;
    }
    if (own.ratePerMinute > 0) state.tokens -= 1;
    state.inFlight += 1;
    state.admitted += 1;
    if (state.inFlight > state.peakInFlight) state.peakInFlight = state.inFlight;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.inFlight = Math.max(0, state.inFlight - 1);
      if (routeState) routeState.inFlight = Math.max(0, routeState.inFlight - 1);
    };
  }

  function snapshot() {
    const items = [];
    for (const [tenantId, s] of tenants) {
      const own = limitsFor(tenantId);
      items.push({
        tenant_id: tenantId,
        in_flight: s.inFlight,
        peak_in_flight: s.peakInFlight,
        admitted: s.admitted,
        throttled_rate: s.throttledRate,
        throttled_in_flight: s.throttledInFlight,
        last_seen_at: new Date(s.lastSeenAt).toISOString(),
        limits: own,
      });
    }
    items.sort((a, b) => b.throttled_rate + b.throttled_in_flight - (a.throttled_rate + a.throttled_in_flight) || b.admitted - a.admitted);
    const routes = [...routeStates.values()].map((s) => ({ tenant_id: s.tenantId, route: s.route, in_flight: s.inFlight, admitted: s.admitted, throttled_rate: s.throttledRate, throttled_in_flight: s.throttledInFlight, limits: routeLimitFor(s.tenantId, s.route) }));
    return { defaults: { ratePerMinute: limits.ratePerMinute, burst: limits.burst, maxInFlight: limits.maxInFlight, routes: limits.routes }, items, routes };
  }

  // Prometheus text format, one series per tenant id (ids, not names: no customer data in metric labels).
  function prometheus() {
    const lines = [];
    const family = (name, help, type, pick) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [tenantId, s] of tenants) lines.push(`${name}{tenant_id="${String(tenantId).replace(/[^0-9A-Za-z_.-]/g, "_")}"} ${pick(s)}`);
    };
    family("helix_tenant_requests_admitted_total", "Requests admitted per tenant.", "counter", (s) => s.admitted);
    family("helix_tenant_requests_throttled_rate_total", "Requests refused for exceeding the tenant request rate.", "counter", (s) => s.throttledRate);
    family("helix_tenant_requests_throttled_busy_total", "Requests refused for exceeding the tenant in-flight limit.", "counter", (s) => s.throttledInFlight);
    family("helix_tenant_requests_in_flight", "Requests running now per tenant.", "gauge", (s) => s.inFlight);
    family("helix_tenant_requests_in_flight_peak", "Highest number of requests running at once per tenant since start.", "gauge", (s) => s.peakInFlight);
    // Per tenant and API module: the module label is the one /metrics uses (a path prefix, never an id).
    const routeFamily = (name, help, type, pick) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const s of routeStates.values()) lines.push(`${name}{tenant_id="${String(s.tenantId).replace(/[^0-9A-Za-z_.-]/g, "_")}",route="${String(s.route).replace(/[^0-9A-Za-z_./-]/g, "_")}"} ${pick(s)}`);
    };
    routeFamily("helix_tenant_route_requests_admitted_total", "Requests admitted per tenant and API module that has a route limit.", "counter", (s) => s.admitted);
    routeFamily("helix_tenant_route_requests_throttled_total", "Requests refused by a route limit, per tenant and API module.", "counter", (s) => s.throttledRate + s.throttledInFlight);
    return `${lines.join("\n")}\n`;
  }

  return { admit, snapshot, prometheus, limits };
}

// Express middleware body used by the auth guards once `req.tenantId` is known.
export function admitRequest(fairness, req, res) {
  const release = fairness.admit(req.tenantId ?? null, moduleOf(req.originalUrl || req.url));
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    release();
  };
  res.once("finish", finish);
  res.once("close", finish);
  // Under overload a client can give up while its request is still queued: by the time the request is admitted the
  // response is already closed and neither event will fire again, so the slot would stay taken for ever (found by the
  // load test: a tenant stuck on "too many requests running at once" with nothing running).
  if (res.destroyed || res.writableEnded || res.closed) finish();
}
