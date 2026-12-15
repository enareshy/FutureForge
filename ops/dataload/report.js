// The step 9 report: each speed target met or missed, the slowest queries, and expression indexes proposed within the
// per-customer limit. Pure functions over measurements, so they can be tested without a database; `proposeAndCheck`
// is the one part that talks to PostgreSQL (it builds a proposed index, re-measures the query, and drops it again).
import { performance } from "node:perf_hooks";
import { poolFor } from "../../server/db-async.js";
import { percentile } from "../loadtest/lib.js";
import { SPEED_TARGETS } from "./profiles.js";

const worst = (customers, pick) => {
  let top = null;
  for (const c of customers) {
    const v = pick(c);
    if (v && (top === null || v.p95_ms > top.p95_ms)) top = { ...v, customer: c.code };
  }
  return top;
};

/** The measured value (worst p95 over customers) of each response-time target in one pass. */
function valuesOf(measured) {
  const cs = measured?.customers ?? [];
  const out = {};
  const screen = worst(cs, (c) => (c.flows.item_screen_assembly?.p95_ms > c.flows.item_screen?.p95_ms ? c.flows.item_screen_assembly : c.flows.item_screen));
  if (screen) out.item_screen = { value: screen.p95_ms, detail: `${screen.customer}, ${screen.n} screens` };
  let search = null;
  for (const c of cs) {
    for (const [name, f] of Object.entries(c.flows)) {
      if (name.startsWith("search.") && (search === null || f.p95_ms > search.value)) search = { value: f.p95_ms, detail: `${c.code}: ${name}` };
    }
  }
  if (search) out.search = search;
  // the deep structure (each level used by three nodes of the next) and the part used by many assemblies: the worse counts
  const chain = worst(cs, (c) => c.flows.where_used_10_chain);
  const wide = worst(cs, (c) => c.flows.where_used_10_wide);
  const wu = wide && (!chain || wide.p95_ms > chain.p95_ms) ? { ...wide, what: "part used by many assemblies" } : chain && { ...chain, what: "wide deep structure" };
  if (wu) out.where_used_10 = { value: wu.p95_ms, detail: `${wu.customer}, ${wu.what}` };
  const bom = worst(cs, (c) => c.flows.bom_read);
  if (bom) out.bom_5000 = { value: bom.p95_ms, detail: `${bom.customer}, ${cs.find((c) => c.code === bom.customer)?.bom_lines ?? "?"} lines` };
  return out;
}

/**
 * Each target with its measured value and whether it was met. A response-time target is judged on the worse of the passes:
 * `measured` (the services, one database) and `http` (the whole request path); both values are kept on the row.
 */
export function judgeTargets({ load, measured, http = null }) {
  const rows = [];
  const service = valuesOf(measured);
  const over = http ? valuesOf(http) : {};
  const add = (key, label, target, unit) => {
    const s = service[key];
    const h = over[key];
    if (!s && !h) {
      rows.push({ key, label, target, unit, measured: null, met: null, service: null, http: null, detail: "not measured" });
      return;
    }
    const top = h && (!s || h.value > s.value) ? h : s;
    rows.push({ key, label, target, unit, measured: top.value, met: top.value <= target, service: s?.value ?? null, http: h?.value ?? null, detail: `${top.detail}${h && top === h ? " (HTTP)" : ""}` });
  };
  add("item_screen", "Item screen", SPEED_TARGETS.item_screen_ms, "ms (p95)");
  add("search", "Search (slowest query)", SPEED_TARGETS.search_ms, "ms (p95)");
  add("where_used_10", "10-level where-used", SPEED_TARGETS.where_used_10_ms, "ms (p95)");
  add("bom_5000", "5,000-line BOM", SPEED_TARGETS.bom_5000_ms, "ms (p95)");
  if (load?.rows_per_min === undefined || load?.rows_per_min === null) rows.push({ key: "loader", label: "Bulk loader", target: SPEED_TARGETS.loader_rows_per_min, unit: "rows/min", measured: null, met: null, service: null, http: null, detail: "not measured" });
  else rows.push({ key: "loader", label: "Bulk loader", target: SPEED_TARGETS.loader_rows_per_min, unit: "rows/min", measured: load.rows_per_min, met: load.rows_per_min >= SPEED_TARGETS.loader_rows_per_min, service: null, http: null, detail: `${load.rows} rows in ${(load.ms / 1000).toFixed(1)} s` });
  // a request the limiter refused, or one that failed, is not a measurement
  if (http && (http.refused > 0 || (http.failures ?? []).length)) rows.push({ key: "http_clean", label: "HTTP pass without refused or failed calls", target: 0, unit: "calls", measured: http.refused + (http.failures ?? []).length, met: false, service: null, http: null, detail: `${http.refused} refused (429), ${(http.failures ?? []).length} failed` });
  return rows;
}

const plansWithSeqScan = (plan) => /Seq Scan on records|Seq Scan on records_p\d/.test(plan ?? "");

/**
 * Expression indexes worth proposing: for each search that filters on a customer's ext key, ranked by its p95, at most
 * the customer's own limit (its size class: `index_limit` on the measured customer; `limit` is the fallback). Each is (tenant_id, (ext->>'key')) WHERE ext->>'key' IS NOT NULL: it leads
 * with tenant_id like every index of the model, and holds only the rows that carry the field, so only customers that define the
 * field pay for it on write. (A partial index on `WHERE tenant_id = n` was tried first and measured: the planner does not use it,
 * because it has no statistics for the expression.) A search whose plan already uses an expression index is not proposed.
 */
export function proposeIndexes({ measured, slowest = [], limit = 0 }) {
  const proposals = [];
  for (const c of measured?.customers ?? []) {
    const candidates = Object.entries(c.flows)
      .filter(([name, f]) => name.startsWith("search.") && f.ext_key)
      .map(([name, f]) => ({ name, key: f.ext_key, p95_ms: f.p95_ms }))
      .sort((a, b) => b.p95_ms - a.p95_ms);
    const cap = c.index_limit ?? limit;
    const take = candidates.slice(0, cap);
    for (const cand of take) {
      const plan = slowest.find((s) => s.sql.includes(`ext->>'${cand.key}'`))?.plan ?? "";
      if (/Index (Only )?Scan using \S*expr\S*/.test(plan)) continue;
      proposals.push({
        customer: c.code,
        tenant_id: c.tenant_id,
        key: cand.key,
        query: cand.name,
        p95_ms: cand.p95_ms,
        seq_scan: plansWithSeqScan(plan),
        ddl: `CREATE INDEX records_ext_${cand.key} ON records (tenant_id, (ext->>'${cand.key}')) WHERE ext->>'${cand.key}' IS NOT NULL;`,
        count_for_customer: take.indexOf(cand) + 1,
        limit: cap,
        size_class: c.size_class ?? null,
      });
    }
  }
  return proposals;
}

/** Build each proposed index, repeat its search, report before and after, and drop it again (the database ends as it began). */
export async function proposeAndCheck(db, proposals, searchSql, { repeat = 30 } = {}) {
  const pool = poolFor(db);
  const timeIt = async (sql, params) => {
    for (let i = 0; i < 3; i += 1) await pool.query(sql, params); // warm the caches and the plan
    const t = [];
    for (let i = 0; i < repeat; i += 1) {
      const s = performance.now();
      await pool.query(sql, params);
      t.push(performance.now() - s);
    }
    return Math.round(percentile(t.sort((a, b) => a - b), 95) * 10) / 10;
  };
  const checked = [];
  for (const p of proposals) {
    const s = searchSql(p);
    if (!s) {
      checked.push({ ...p, checked: false });
      continue;
    }
    const before = await timeIt(s.sql, s.params);
    const name = `records_ext_${p.key}`;
    const built = performance.now();
    await pool.query(p.ddl);
    const build_ms = Math.round(performance.now() - built);
    await pool.query("ANALYZE records");
    const after = await timeIt(s.sql, s.params);
    await pool.query(`DROP INDEX IF EXISTS ${name}`);
    checked.push({ ...p, checked: true, before_p95_ms: before, after_p95_ms: after, build_ms, helps: after < before * 0.7 });
  }
  return checked;
}

/** Slow searches that no expression index fixes: a text search over `name` scans the whole partition. */
export function otherSuggestions({ measured, slowest = [] }) {
  const out = [];
  const slow = (measured?.customers ?? []).some((c) => (c.flows["search.name_contains"]?.p95_ms ?? 0) > SPEED_TARGETS.search_ms * 0.25);
  const scans = slowest.some((s) => /name ILIKE/.test(s.sql) && /Seq Scan on records/.test(s.plan ?? ""));
  if (slow && scans) {
    out.push({
      why: "search.name_contains scans every row of the partition (an ILIKE '%text%' cannot use a btree). A trigram index serves it for all customers at once; it needs the pg_trgm extension.",
      ddl: "CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE INDEX records_name_trgm ON records USING gin (name gin_trgm_ops);",
    });
  }
  return out;
}

export function buildReport({ profile, load, measured, measuredRls = null, measuredHttp = null, slowest = [], proposals = [], sizeClasses = [] }) {
  const judged = judgeTargets({ load, measured: measuredRls ?? measured, http: measuredHttp });
  return {
    generated_at: new Date().toISOString(),
    profile: { name: profile.name, description: profile.description, customers: profile.customers.map((c) => ({ code: c.code, items: c.items, bundle: c.bundle })), chain_depth: profile.chain_depth, big_bom_lines: profile.big_bom_lines, samples: profile.samples },
    basis: `${measuredRls ? "services as the application role with row-level security on (production-like)" : "services as the database owner (row-level security bypassed)"}${measuredHttp ? "; and through HTTP (sign-in, JSON, permission checks and the fairness limiter included), judged on the worse of the two" : "; NOT through HTTP in this run"}`,
    targets: judged,
    all_met: judged.every((t) => t.met === true),
    load,
    measured_owner: measured,
    measured_rls: measuredRls,
    measured_http: measuredHttp,
    slowest,
    proposals,
    other_suggestions: otherSuggestions({ measured: measuredRls ?? measured, slowest }),
    size_classes: sizeClasses.map((c) => ({ class_key: c.class_key, limit: c.expression_index_limit })),
    customer_limits: (measuredRls ?? measured)?.customers?.map((c) => ({ code: c.code, size_class: c.size_class ?? null, limit: c.index_limit ?? null })) ?? [],
  };
}

const fmt = (n) => (n == null ? "-" : Number(n).toLocaleString("en-US"));

export function renderMarkdown(report) {
  const L = [];
  L.push(`# Load test report: profile \`${report.profile.name}\``, "");
  L.push(`Generated ${report.generated_at}. Basis for the verdicts: ${report.basis}.`, "");
  L.push("## Data", "", "| Customer | Items | Registry bundle |", "| --- | ---: | --- |");
  for (const c of report.profile.customers) L.push(`| ${c.code} | ${fmt(c.items)} | ${c.bundle ?? "core only"} |`);
  if (report.load) L.push("", `Loaded ${fmt(report.load.rows)} rows (records, outbox events, relations, BOM lines) in ${(report.load.ms / 1000).toFixed(1)} s: **${fmt(report.load.rows_per_min)} rows/min**.`);
  L.push("", "## Speed targets", "", "| Target | Limit | Measured (worst) | Services | HTTP | Verdict | Where |", "| --- | ---: | ---: | ---: | ---: | --- | --- |");
  for (const t of report.targets) {
    const verdict = t.met === null ? "not measured" : t.met ? "**met**" : "**MISSED**";
    L.push(`| ${t.label} | ${t.target < 0 ? "" : t.unit.startsWith("rows") ? "at least " : "under "}${fmt(t.target)} ${t.unit} | ${t.measured == null ? "-" : fmt(t.measured)} | ${t.service == null ? "-" : fmt(t.service)} | ${t.http == null ? "-" : fmt(t.http)} | ${verdict} | ${t.detail} |`);
  }
  L.push("", report.all_met ? "All targets met." : `Missed or not measured: ${report.targets.filter((t) => t.met !== true).map((t) => t.label).join(", ")}.`);
  const pass = report.measured_rls ?? report.measured_owner;
  if (pass) {
    const names = [...new Set(pass.customers.flatMap((c) => Object.keys(c.flows)))];
    L.push("", "## Flows (p95 ms)", "", "| Customer | " + names.join(" | ") + " |", "| --- |" + names.map(() => " ---: |").join(""));
    for (const c of pass.customers) L.push(`| ${c.code} | ` + names.map((k) => c.flows[k]?.p95_ms ?? "-").join(" | ") + " |");
  }
  const h = report.measured_http;
  if (h) {
    const names = [...new Set(h.customers.flatMap((c) => Object.keys(c.flows)))];
    L.push("", "## Through HTTP (p95 ms, response size KB)", "", `Signed in as the seeded administrator; ${h.refused} calls refused by the limiter, ${(h.failures ?? []).length} failed. Another customer's item over HTTP answered ${h.wall_status_for_other_customer ?? "-"} (404 means the wall holds).`, "", "| Customer | " + names.join(" | ") + " |", "| --- |" + names.map(() => " ---: |").join(""));
    for (const c of h.customers) L.push(`| ${c.code} | ` + names.map((k) => (c.flows[k] ? `${c.flows[k].p95_ms} (${c.flows[k].response_kb})` : "-")).join(" | ") + " |");
  }
  L.push("", "## Slowest queries", "");
  if (!report.slowest.length) L.push("None captured.");
  report.slowest.forEach((s, i) => {
    L.push(`${i + 1}. p95 **${s.p95_ms} ms**, p50 ${s.p50_ms} ms, max ${s.max_ms} ms, ${s.calls} calls`, "", "   ```sql", `   ${s.sql}`, "   ```");
    const scans = (s.plan ?? "").split("\n").filter((l) => /Seq Scan|Index Scan|Index Only Scan|Bitmap Heap Scan/.test(l)).slice(0, 4).map((l) => l.trim());
    if (scans.length) L.push("", "   Plan: " + scans.join("; "));
    L.push("");
  });
  L.push(`## Proposed expression indexes (limit by size class: ${report.size_classes.map((c) => `${c.class_key} ${c.limit}`).join(", ")})`, "", "Limits in force: " + report.customer_limits.map((c) => `${c.code} ${c.size_class ?? "?"} = ${c.limit ?? "?"}`).join(", ") + ".", "");
  const helps = report.proposals.filter((p) => p.helps || !p.checked);
  const noGain = report.proposals.filter((p) => p.checked && !p.helps);
  if (!helps.length) L.push("None recommended: no search on a customer's ext field gained enough from an index at this size.");
  for (const p of helps) {
    const effect = p.checked ? `p95 ${p.before_p95_ms} ms -> ${p.after_p95_ms} ms, build ${p.build_ms} ms` : "not re-measured";
    L.push(`- **${p.customer}** \`${p.key}\` (${p.query}, ${p.count_for_customer} of ${p.limit}): ${effect}`, "  ```sql", `  ${p.ddl}`, "  ```");
  }
  if (noGain.length) {
    L.push("", "Tested and not worth adding at this size (measured before and after, then dropped):", "");
    for (const p of noGain) L.push(`- ${p.customer} \`${p.key}\` (${p.query}): p95 ${p.before_p95_ms} ms -> ${p.after_p95_ms} ms`);
  }
  if (report.other_suggestions?.length) {
    L.push("", "Other suggestions (not expression indexes, so not counted against the per-customer limit; not measured here):", "");
    for (const o of report.other_suggestions) L.push(`- ${o.why}`, "  ```sql", `  ${o.ddl}`, "  ```");
  }
  L.push("", "Each proposal leads with tenant_id and holds only rows that carry the field, so only customers that define it pay on write; in practice only attributes the registry marks `heavy` should get one. The indexes were built, measured and dropped; the database is as it was.");
  return L.join("\n") + "\n";
}
