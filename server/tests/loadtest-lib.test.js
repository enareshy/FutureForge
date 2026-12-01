import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { availability, evaluate, MONTH_SECONDS, outages, parseArgs, percentile, summarize, thinkTime } from "../../ops/loadtest/lib.js";

describe("load test statistics", () => {
  test("percentiles use the nearest rank", () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(v, 50), 50);
    assert.equal(percentile(v, 95), 95);
    assert.equal(percentile(v, 99), 99);
    assert.equal(percentile([], 95), null);
    assert.equal(percentile([7], 99), 7);
  });

  test("429 is throttling, not an error; 5xx and network failures are errors; latency counts successes only", () => {
    const s = [
      ...Array.from({ length: 90 }, (_, i) => ({ ms: i + 1, status: 200, name: "a" })),
      ...Array.from({ length: 5 }, () => ({ ms: 5, status: 429, name: "a" })),
      { ms: 9000, status: 503, name: "b" },
      { ms: 10000, status: 0, name: "b" },
      { ms: 3, status: 404, name: "b" },
    ];
    const r = summarize(s, 10);
    assert.equal(r.requests, 98);
    assert.equal(r.rps, 9.8);
    assert.equal(r.throttled, 5);
    assert.equal(r.failed, 2);
    assert.equal(r.client_errors, 1);
    assert.equal(r.p95_ms, 86);
    assert.equal(r.routes.b.failed, 2);
    assert.ok(Math.abs(r.error_rate - 2 / 98) < 1e-9);
  });

  test("the verdict fails on slow, failing or heavily throttled runs", () => {
    const base = { p95_ms: 500, error_rate: 0, requests: 1000, throttled: 0 };
    assert.equal(evaluate(base).pass, true);
    assert.equal(evaluate({ ...base, p95_ms: 2500 }).pass, false);
    assert.equal(evaluate({ ...base, error_rate: 0.01 }).pass, false);
    assert.equal(evaluate({ ...base, throttled: 50 }).pass, false);
    assert.equal(evaluate({ ...base, p95_ms: null }).pass, false); // nothing succeeded
  });

  test("think time has the requested mean and no negative values", () => {
    let seed = 1;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const xs = Array.from({ length: 20000 }, () => thinkTime(5000, rnd));
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    assert.ok(xs.every((x) => x >= 0));
    assert.ok(Math.abs(mean - 5000) < 200, `mean ${mean}`);
    assert.equal(thinkTime(0), 0);
  });

  test("arguments parse as --k v and --k=v, flags without a value are true", () => {
    assert.deepEqual(parseArgs(["--users", "10", "--base=http://x", "--json"]), { users: "10", base: "http://x", json: "true" });
  });
});

describe("failover probe", () => {
  const run = (pattern, interval = 1000) => pattern.split("").map((c, i) => ({ t: 1_000_000 + i * interval, up: c === "u" }));

  test("an outage runs from the first failed probe to the first success after it", () => {
    const o = outages(run("uuddduu"), 1000);
    assert.equal(o.length, 1);
    assert.equal(o[0].seconds, 3);
  });

  test("separate outages are separate; one that never recovers is open and counted to the end", () => {
    const o = outages(run("udud" + "ddd"), 1000);
    assert.deepEqual(o.map((x) => x.seconds), [1, 1 + 3]);
    assert.equal(o[1].open, true);
    assert.deepEqual(outages(run("uuuu"), 1000), []);
  });

  test("availability and the share of the monthly 99.9% budget", () => {
    const a = availability(run("u".repeat(95) + "d".repeat(5)), 1000);
    assert.equal(a.downtime_seconds, 5);
    assert.equal(a.longest_outage_seconds, 5);
    assert.ok(Math.abs(a.availability - 0.95) < 1e-9);
    assert.ok(Math.abs(a.monthly_budget_seconds - MONTH_SECONDS * 0.001) < 1e-6);
    assert.ok(Math.abs(a.budget_used - 5 / (MONTH_SECONDS * 0.001)) < 1e-12);
  });
});
