#!/usr/bin/env node
// Load test for an enterprise API (a cell, or the dev stack). Closed-loop virtual users: each one picks a request from a
// weighted mix, waits an exponentially distributed think time (mean 5 s = 0.2 requests per user per second, the sizing
// assumption), and repeats. Read-only by default. Prints a summary and exits 1 when a target is missed.
//
//   node ops/loadtest/load.js --base http://127.0.0.1:3001 --users 200 --duration 120 --ramp 30
//
//   --users N        virtual users (default 50)           --think MS   mean think time (default 5000)
//   --duration S     seconds at full load (default 60)    --ramp S     seconds to reach full load (default 10)
//   --timeout MS     request timeout (default 10000)      --json FILE  also write the result as JSON
//   --p95 MS --error-rate F --max-throttled F             override the targets (defaults: 2000 ms, 0.001, 0.01)
//   --paths a,b,c    GET paths replacing the default mix (each path is used with equal weight)
//
// Accounts: LOAD_ACCOUNTS='[{"username":"u1","password":"p"},...]' (virtual users are spread over them, so several
// customers can be loaded at once), or LOAD_USER / LOAD_PASSWORD. Passwords come from the environment only.
import { writeFileSync } from "node:fs";
import { DEFAULT_SLO, evaluate, parseArgs, summarize, thinkTime } from "./lib.js";

const DEFAULT_MIX = [
  { name: "me", path: "/api/auth/me", weight: 3 },
  { name: "users", path: "/api/users?pageSize=20", weight: 2 },
  { name: "boms", path: "/api/v1/bom/boms?pageSize=20", weight: 3 },
  { name: "tenants", path: "/api/tenants?pageSize=20", weight: 1 },
  { name: "health", path: "/api/health", weight: 1, auth: false },
];

function pick(mix, random = Math.random) {
  const total = mix.reduce((a, m) => a + m.weight, 0);
  let r = random() * total;
  for (const m of mix) {
    r -= m.weight;
    if (r <= 0) return m;
  }
  return mix[mix.length - 1];
}

async function login(base, account, timeout) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(account),
    signal: AbortSignal.timeout(timeout),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.token) throw new Error(`login of ${account.username} failed (${res.status}${body.mfaRequired ? ", MFA is on" : ""})`);
  return body.token;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = String(args.base || "http://127.0.0.1:3001").replace(/\/+$/, "");
  const users = Number(args.users || 50);
  const duration = Number(args.duration || 60);
  const ramp = Number(args.ramp || 10);
  const think = Number(args.think ?? 5000);
  const timeout = Number(args.timeout || 10000);
  const slo = {
    p95_ms: Number(args.p95 || DEFAULT_SLO.p95_ms),
    error_rate: Number(args["error-rate"] || DEFAULT_SLO.error_rate),
    max_throttled_share: Number(args["max-throttled"] || DEFAULT_SLO.max_throttled_share),
  };
  const mix = args.paths ? String(args.paths).split(",").map((p) => ({ name: p.split("?")[0], path: p, weight: 1 })) : DEFAULT_MIX;
  const accounts = process.env.LOAD_ACCOUNTS
    ? JSON.parse(process.env.LOAD_ACCOUNTS)
    : [{ username: process.env.LOAD_USER || "admin", password: process.env.LOAD_PASSWORD || "" }];
  if (!accounts.every((a) => a.password)) throw new Error("Set LOAD_PASSWORD (or LOAD_ACCOUNTS) in the environment");

  console.log(`logging in ${accounts.length} account(s)...`);
  const tokens = [];
  for (const a of accounts) tokens.push(await login(base, a, timeout));

  const samples = [];
  const started = Date.now();
  const rampEnd = started + ramp * 1000;
  const end = rampEnd + duration * 1000;

  async function user(i) {
    // Users join evenly over the ramp.
    await new Promise((r) => setTimeout(r, (ramp * 1000 * i) / users));
    const token = tokens[i % tokens.length];
    while (Date.now() < end) {
      const m = pick(mix);
      const t0 = performance.now();
      let status = 0;
      try {
        const res = await fetch(`${base}${m.path}`, {
          headers: m.auth === false ? {} : { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(timeout),
        });
        await res.arrayBuffer();
        status = res.status;
      } catch {
        status = 0;
      }
      const ms = performance.now() - t0;
      // Only the steady part (full load) is measured; the ramp warms caches and pools.
      if (Date.now() >= rampEnd) {
        samples.push({ ms, status, name: m.name });
      }
      await new Promise((r) => setTimeout(r, thinkTime(think)));
    }
  }

  console.log(`${users} users, ramp ${ramp}s, then ${duration}s at full load (think ${think} ms => ~${((users * 1000) / think).toFixed(0)} req/s offered)`);
  await Promise.all(Array.from({ length: users }, (_, i) => user(i)));

  const seconds = duration; // the measured window; users still sleeping after `end` add no requests
  const summary = summarize(samples, seconds);
  const verdict = evaluate(summary, slo);
  const result = { base, users, think_ms: think, duration_s: duration, accounts: accounts.length, summary, verdict };

  console.log(`\nrequests ${summary.requests}  rate ${summary.rps}/s  ok ${summary.ok}  throttled(429) ${summary.throttled}  failed ${summary.failed}`);
  console.log(`latency p50 ${summary.p50_ms?.toFixed(0)} ms  p95 ${summary.p95_ms?.toFixed(0)} ms  p99 ${summary.p99_ms?.toFixed(0)} ms  max ${summary.max_ms?.toFixed(0)} ms`);
  for (const [name, r] of Object.entries(summary.routes)) {
    console.log(`  ${name.padEnd(34)} n=${String(r.requests).padEnd(6)} p95=${r.p95_ms?.toFixed(0) ?? "-"} ms  failed=${r.failed}`);
  }
  for (const c of verdict.checks) console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
  if (args.json) writeFileSync(String(args.json), JSON.stringify(result, null, 2));
  process.exit(verdict.pass ? 0 : 1);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(2);
});
