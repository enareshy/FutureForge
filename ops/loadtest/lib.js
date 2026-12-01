// Pure helpers of the load and failover tools: statistics, outage detection, pass/fail rules. No network here.

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

/** samples: [{ ms, status, name }] where status is an HTTP status, or 0 for a network error / timeout. */
export function summarize(samples, seconds) {
  const ok = samples.filter((s) => s.status >= 200 && s.status < 400);
  const throttled = samples.filter((s) => s.status === 429);
  const clientErr = samples.filter((s) => s.status >= 400 && s.status < 500 && s.status !== 429);
  const failed = samples.filter((s) => s.status === 0 || s.status >= 500);
  const times = ok.map((s) => s.ms).sort((a, b) => a - b);
  const byName = {};
  for (const s of samples) {
    const b = (byName[s.name] ||= { n: 0, times: [], failed: 0 });
    b.n += 1;
    if (s.status >= 200 && s.status < 400) b.times.push(s.ms);
    if (s.status === 0 || s.status >= 500) b.failed += 1;
  }
  const routes = Object.fromEntries(
    Object.entries(byName).map(([name, b]) => {
      const t = b.times.sort((x, y) => x - y);
      return [name, { requests: b.n, failed: b.failed, p50_ms: percentile(t, 50), p95_ms: percentile(t, 95), p99_ms: percentile(t, 99) }];
    })
  );
  const total = samples.length;
  return {
    requests: total,
    seconds,
    rps: seconds > 0 ? Number((total / seconds).toFixed(1)) : null,
    ok: ok.length,
    throttled: throttled.length,
    client_errors: clientErr.length,
    failed: failed.length,
    // Throttled (429) is the fairness limiter working, not a fault; it is reported apart and not counted as an error.
    error_rate: total ? failed.length / total : 0,
    p50_ms: percentile(times, 50),
    p95_ms: percentile(times, 95),
    p99_ms: percentile(times, 99),
    max_ms: times.length ? times[times.length - 1] : null,
    routes,
  };
}

/** Default targets: the alert thresholds (docs/MONITORING.md) and the 99.9% availability target. */
export const DEFAULT_SLO = Object.freeze({ p95_ms: 2000, error_rate: 0.001, max_throttled_share: 0.01 });

export function evaluate(summary, slo = DEFAULT_SLO) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  add("p95 latency", summary.p95_ms != null && summary.p95_ms <= slo.p95_ms, `${summary.p95_ms ?? "n/a"} ms (limit ${slo.p95_ms})`);
  add("error rate", summary.error_rate <= slo.error_rate, `${(summary.error_rate * 100).toFixed(3)}% (limit ${(slo.error_rate * 100).toFixed(3)}%)`);
  const share = summary.requests ? summary.throttled / summary.requests : 0;
  add("throttled share", share <= slo.max_throttled_share, `${(share * 100).toFixed(2)}% (limit ${(slo.max_throttled_share * 100).toFixed(2)}%)`);
  return { pass: checks.every((c) => c.pass), checks };
}

/**
 * probes: [{ t, up }] ordered by time t (ms since epoch), one per interval.
 * An outage runs from the first failed probe to the first success after it (or to the end if it never recovers).
 */
export function outages(probes, intervalMs) {
  const found = [];
  let start = null;
  for (const p of probes) {
    if (!p.up && start === null) start = p.t;
    if (p.up && start !== null) {
      found.push({ from: start, to: p.t, seconds: (p.t - start) / 1000 });
      start = null;
    }
  }
  if (start !== null && probes.length) {
    const last = probes[probes.length - 1].t + intervalMs;
    found.push({ from: start, to: last, seconds: (last - start) / 1000, open: true });
  }
  return found;
}

export const MONTH_SECONDS = 30 * 24 * 3600;

/** What the probe run says against the availability target: downtime, availability, share of the monthly budget. */
export function availability(probes, intervalMs, target = 0.999) {
  const list = outages(probes, intervalMs);
  const down = list.reduce((a, o) => a + o.seconds, 0);
  const span = probes.length ? (probes[probes.length - 1].t - probes[0].t) / 1000 + intervalMs / 1000 : 0;
  const budget = MONTH_SECONDS * (1 - target);
  return {
    probes: probes.length,
    seconds: span,
    outages: list,
    downtime_seconds: down,
    longest_outage_seconds: list.reduce((a, o) => Math.max(a, o.seconds), 0),
    availability: span ? 1 - down / span : null,
    monthly_budget_seconds: budget,
    budget_used: budget ? down / budget : null,
  };
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const [k, inline] = a.slice(2).split("=");
    out[k] = inline !== undefined ? inline : argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
  }
  return out;
}

/** Exponentially distributed think time with the given mean: many short pauses, a few long ones, like real people. */
export function thinkTime(meanMs, random = Math.random) {
  if (meanMs <= 0) return 0;
  return -Math.log(1 - random()) * meanMs;
}
