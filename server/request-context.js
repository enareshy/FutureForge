// Per-request memoization.
//
// The synchronous service layer resolves the same authorization state several
// times per request (every `requirePermission` guard, plus route code that
// inspects the actor's access). Computing it once per request and reusing it
// removes a large amount of duplicated database work without any cross-request
// staleness: the cache lives for exactly one request and is never shared.
//
// Backed by AsyncLocalStorage so the context follows the request through the
// promise boundaries the Express handlers introduce. Outside a request (CLI
// scripts, seeders, tests) `memoize` simply computes without caching.
import { AsyncLocalStorage } from "node:async_hooks";

const storage = new AsyncLocalStorage();

export function runWithRequestContext(fn) {
  return storage.run(new Map(), fn);
}

export function memoize(key, compute) {
  const store = storage.getStore();
  if (!store) return compute();
  if (store.has(key)) return store.get(key);
  const value = compute();
  store.set(key, value);
  return value;
}

// Async counterpart. The promise itself is cached, so concurrent and repeated
// awaits within one request resolve the computation exactly once — important
// now that the same authorization state may be resolved from several awaited
// guards. Outside a request the computation still runs, just uncached.
export function memoizeAsync(key, compute) {
  const store = storage.getStore();
  if (!store) return Promise.resolve().then(compute);
  if (store.has(key)) return store.get(key);
  const promise = Promise.resolve().then(compute);
  store.set(key, promise);
  return promise;
}

// Request-scoped values (for example the authenticated actor). The access layer reads the actor from here so that
// record-level checks cannot be forgotten by a route: anything running inside a request is checked, and anything
// running outside one (jobs, CLI, seeders, tests that call services directly) is a system context and is not.
export function setRequestValue(key, value) {
  const store = storage.getStore();
  if (store) store.set(`ctx:${key}`, value);
}

export function getRequestValue(key) {
  const store = storage.getStore();
  return store ? store.get(`ctx:${key}`) : undefined;
}

/** True while code runs inside an HTTP request (as opposed to a job, a script, a seeder or a test calling a service directly). */
export function inRequestContext() {
  return storage.getStore() != null;
}
