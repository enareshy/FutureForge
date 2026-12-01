#!/usr/bin/env node
// Availability probe for failover tests. Calls the API once per interval while you break something (kill a pod, drain a
// node, fail the database over) and reports every outage, the longest one and the share of the monthly 99.9% budget used.
//
//   node ops/loadtest/probe.js --base https://cell.example --duration 600 --interval 1000 --max-outage 120
//
// Two checks per interval: `/api/health` (the process is up; it does not touch the database) and, when LOAD_USER and
// LOAD_PASSWORD are set, `/api/auth/me` with a session (the process can reach its database). The second is the one a
// database failover shows up in. A check is "up" only when every configured check answered 2xx within the timeout.
// Exits 1 when the longest outage is longer than --max-outage seconds (default 60: the RTO working figure is 60 minutes
// for a region, but a pod or node loss should be invisible and a database failover is about two minutes).
import { writeFileSync } from "node:fs";
import { availability, parseArgs } from "./lib.js";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = String(args.base || "http://127.0.0.1:3001").replace(/\/+$/, "");
  const interval = Number(args.interval || 1000);
  const duration = Number(args.duration || 120);
  const timeout = Number(args.timeout || 2000);
  const maxOutage = Number(args["max-outage"] || 60);
  let token = null;
  if (process.env.LOAD_USER && process.env.LOAD_PASSWORD) {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: process.env.LOAD_USER, password: process.env.LOAD_PASSWORD }),
      signal: AbortSignal.timeout(10000),
    });
    token = (await res.json().catch(() => ({}))).token || null;
    if (!token) throw new Error(`login failed (${res.status})`);
  } else {
    console.warn("No LOAD_USER/LOAD_PASSWORD: probing /api/health only, which does not notice a database failure.");
  }

  const check = async (path, headers = {}) => {
    try {
      const res = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(timeout) });
      await res.arrayBuffer();
      return res.ok;
    } catch {
      return false;
    }
  };

  const probes = [];
  const end = Date.now() + duration * 1000;
  let lastState = null;
  console.log(`probing ${base} every ${interval} ms for ${duration} s`);
  while (Date.now() < end) {
    const t = Date.now();
    const checks = [check("/api/health")];
    if (token) checks.push(check("/api/auth/me", { authorization: `Bearer ${token}` }));
    const up = (await Promise.all(checks)).every(Boolean);
    probes.push({ t, up });
    if (up !== lastState) {
      console.log(`${new Date(t).toISOString()}  ${up ? "UP" : "DOWN"}`);
      lastState = up;
    }
    await new Promise((r) => setTimeout(r, Math.max(0, interval - (Date.now() - t))));
  }

  const report = availability(probes, interval);
  console.log(`\nprobes ${report.probes}  window ${report.seconds.toFixed(0)} s  outages ${report.outages.length}`);
  for (const o of report.outages) console.log(`  ${new Date(o.from).toISOString()}  ${o.seconds.toFixed(1)} s${o.open ? "  (never recovered)" : ""}`);
  console.log(`downtime ${report.downtime_seconds.toFixed(1)} s, longest ${report.longest_outage_seconds.toFixed(1)} s, availability ${(report.availability * 100).toFixed(3)}%`);
  console.log(`monthly 99.9% budget: ${report.monthly_budget_seconds.toFixed(0)} s; this run used ${(report.budget_used * 100).toFixed(1)}% of it`);
  const pass = report.longest_outage_seconds <= maxOutage;
  console.log(`${pass ? "PASS" : "FAIL"}  longest outage ${report.longest_outage_seconds.toFixed(1)} s (limit ${maxOutage} s)`);
  if (args.json) writeFileSync(String(args.json), JSON.stringify(report, null, 2));
  process.exit(pass ? 0 : 1);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(2);
});
