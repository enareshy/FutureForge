// The pilot flows measured through HTTP (data model phase 1, step 9): JSON, sign-in, permission checks and the fairness
// limiter are in these figures, which the service-level pass leaves out.
//
// One loaded customer is mapped to the seeded `helix` organisation (profiles.js: `org`), so the seeded administrator can read it.
// The app runs against the load-test database as the plain application role with the tenant wall on, like production. The
// limiter stays ON: only its allowances are raised, because one test client would otherwise be refused after 300 calls a minute
// (the per-IP backstop). Every 429 is counted and reported, and a run with any 429 does not count as measured.
import http from "node:http";
import { performance } from "node:perf_hooks";
import { percentile } from "../loadtest/lib.js";
import { prng, itemNumber } from "./generate.js";
import { searchQueries, appRoleHandle, APP_ROLE } from "./loadtest.js";

const LIMIT_ENV = { HELIX_API_RATE_PER_IP_PER_MINUTE: "1000000", HELIX_TENANT_RATE_PER_MINUTE: "1000000", HELIX_TENANT_BURST: "100000", HELIX_TENANT_MAX_INFLIGHT: "64" };
const round = (x) => Math.round(x * 10) / 10;

function client(port) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  const call = (method, path, { token, body } = {}) =>
    new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const t = performance.now();
      const req = http.request(
        { hostname: "127.0.0.1", port, path, method, agent, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const buf = Buffer.concat(chunks);
            const text = buf.toString("utf8");
            let parsed = null;
            try { parsed = text ? JSON.parse(text) : null; } catch { /* keep null */ }
            resolve({ status: res.statusCode, body: parsed, bytes: buf.length, ms: performance.now() - t });
          });
        }
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  return { call, close: () => agent.destroy() };
}

/** Open the application over the load-test database as the application role. Returns the server and a way to stop it. */
async function startApp(ownerDb) {
  await appRoleHandle(ownerDb); // creates the role and its grants (the tables exist by now: migrated and seeded)
  const saved = {};
  const set = (k, v) => { saved[k] = process.env[k]; process.env[k] = v; };
  set("PGDATABASE", ownerDb.__config.database);
  if (ownerDb.__schema && ownerDb.__schema !== "public") set("HELIX_DB_SCHEMA", ownerDb.__schema);
  set("PGUSER", APP_ROLE);
  set("PGPASSWORD", "loadtest");
  set("DB_TENANT_RLS", "on");
  for (const [k, v] of Object.entries(LIMIT_ENV)) set(k, v);
  const { openDatabase } = await import("../../server/db.js");
  const { createApp } = await import("../../server/app.js");
  const appDb = openDatabase();
  const server = http.createServer(createApp(appDb));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    async stop() {
      await new Promise((r) => server.close(r));
      await appDb.close();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

/**
 * Measure the flows of the customer mapped to the seeded organisation, through HTTP. `loaded` is what loadProfile returned.
 * Returns the same shape as measureFlows (customers[].flows) plus the response sizes and the count of refused calls.
 */
export async function measureHttp(ownerDb, loaded, profile, { seed = 7, log = () => {} } = {}) {
  const customer = loaded.customers.find((c) => c.org);
  if (!customer) return null;
  const app = await startApp(ownerDb);
  const api = client(app.port);
  try {
    const login = await api.call("POST", "/api/auth/login", { body: { username: "admin", password: "HelixAdmin!42" } });
    if (login.status !== 200 || !login.body?.token) throw new Error(`login failed over HTTP: ${login.status}`);
    const token = login.body.token;
    log(`HTTP pass: ${customer.code} as the seeded administrator on port ${app.port}`);
    const rnd = prng(seed + customer.tenant_id);
    const n = profile.samples;
    let refused = 0;
    const failures = [];
    const sizes = {};
    const one = async (flow, path) => {
      const r = await api.call("GET", path, { token });
      if (r.status === 429) refused += 1;
      else if (r.status !== 200) failures.push(`${flow} ${path} -> ${r.status}`);
      sizes[flow] = Math.max(sizes[flow] ?? 0, r.bytes);
      return r;
    };
    const sample = async (flow, count, pathOf) => {
      await one(flow, pathOf(0)); // one unmeasured call: connection and plan caches
      const times = [];
      for (let i = 0; i < count; i += 1) {
        const r = await one(flow, pathOf(i));
        times.push(r.ms);
      }
      times.sort((a, b) => a - b);
      return { n: times.length, p50_ms: round(percentile(times, 50)), p95_ms: round(percentile(times, 95)), max_ms: round(times[times.length - 1] ?? 0), response_kb: round((sizes[flow] ?? 0) / 1024) };
    };
    const base = "/api/v1/records";
    const num = () => itemNumber(customer.code, 1 + Math.floor(rnd() * customer.numbers.items));
    const asm = () => itemNumber(customer.code, (1 + Math.floor(rnd() * Math.floor(customer.numbers.items / customer.numbers.assembly_every))) * customer.numbers.assembly_every);
    const flows = {};
    flows.item_screen = await sample("item_screen", n, () => `${base}/${encodeURIComponent(num())}`);
    flows.item_screen_assembly = await sample("item_screen_assembly", n, () => `${base}/${encodeURIComponent(asm())}`);
    for (const s of searchQueries(customer, rnd)) {
      flows[s.name] = { ...(await sample(s.name, n, () => {
        const a = s.args();
        const qs = new URLSearchParams({ mode: s.mode, q: a.q ?? "" });
        if (a.type_key) qs.set("type", a.type_key);
        if (a.key) qs.set("key", a.key);
        return `${base}/search?${qs}`;
      })), ext_key: s.ext_key ?? null };
    }
    const half = Math.max(5, Math.floor(n / 2));
    flows.where_used_10_chain = await sample("where_used_10_chain", half, () => `${base}/${encodeURIComponent(customer.numbers.leaf)}/where-used?depth=10`);
    if (customer.numbers.common) flows.where_used_10_wide = await sample("where_used_10_wide", half, () => `${base}/${encodeURIComponent(customer.numbers.common)}/where-used?depth=10`);
    flows.bom_read = await sample("bom_read", half, () => `${base}/${encodeURIComponent(customer.numbers.big_assembly)}/bom`);
    const bomOnce = await api.call("GET", `${base}/${encodeURIComponent(customer.numbers.big_assembly)}/bom`, { token });
    const bomLinesRead = bomOnce.body?.total ?? null;
    // another customer's number must not be readable: the wall holds over HTTP too
    const other = loaded.customers.find((c) => !c.org);
    const wall = other ? (await api.call("GET", `${base}/${encodeURIComponent(itemNumber(other.code, 1))}`, { token })).status : null;
    return { rls: true, http: true, refused, failures, wall_status_for_other_customer: wall, customers: [{ code: customer.code, tenant_id: customer.tenant_id, flows, bom_lines: bomLinesRead }] };
  } finally {
    api.close();
    await app.stop();
  }
}
