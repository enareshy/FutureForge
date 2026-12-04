import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// The monitoring files cannot be run here (no Prometheus, Grafana or Vector), so these checks keep them honest against the code:
// every Helix metric a dashboard or an alert reads is one the services really emit, the worker is scraped on the port it serves,
// and the log pipeline strips what must never reach a log store.
const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const monitoring = new URL("deploy/monitoring/", root);

const emitted = new Set(
  ["server/services/metrics.js", "server/services/job-execution/worker-metrics.js", "server/services/fairness.js"].flatMap((file) => [...read(file).matchAll(/(helix_[a-z0-9_]+)/g)].map((m) => m[1]))
);
const histograms = new Set([...emitted].filter((n) => /_seconds$/.test(n)));
const known = (metric) => emitted.has(metric) || [...histograms].some((h) => metric === `${h}_bucket` || metric === `${h}_sum` || metric === `${h}_count`);
// A name ending in "_" is a prefix inside a regular expression (for example a __name__ matcher), not a metric.
const metricsIn = (text) => [...new Set([...text.matchAll(/\b(helix_[a-z0-9_]+)/g)].map((m) => m[1]))].filter((n) => !n.endsWith("_"));

describe("dashboards", () => {
  const files = readdirSync(new URL("dashboards/", monitoring)).filter((f) => f.endsWith(".json"));
  const dashboards = files.map((f) => ({ file: f, json: JSON.parse(readFileSync(join(new URL("dashboards/", monitoring).pathname.replace(/^\/([A-Za-z]:)/, "$1"), f), "utf8")) }));

  test("there is a dashboard for the API, the customers and the jobs", () => {
    assert.deepEqual(dashboards.map((d) => d.json.uid).sort(), ["helix-api", "helix-jobs", "helix-tenants"]);
  });

  test("each dashboard is well formed: unique panel ids, a title, a query and a data source variable", () => {
    for (const { file, json } of dashboards) {
      assert.ok(json.title && json.panels.length >= 5, file);
      const ids = json.panels.map((p) => p.id);
      assert.equal(new Set(ids).size, ids.length, `${file}: panel ids repeat`);
      for (const p of json.panels) {
        assert.ok(p.title && p.targets.length, `${file}: ${p.title} has no query`);
        for (const t of p.targets) assert.match(t.datasource.uid, /^\$\{DS_PROMETHEUS\}$/);
      }
      assert.ok(json.templating.list.some((v) => v.name === "DS_PROMETHEUS"));
    }
  });

  test("every Helix metric a dashboard reads is emitted by the services", () => {
    for (const { file, json } of dashboards) {
      for (const metric of metricsIn(JSON.stringify(json))) assert.ok(known(metric), `${file} reads ${metric}, which no service emits`);
    }
  });
});

describe("alert rules and scrape jobs", () => {
  test("every Helix metric an alert rule reads is emitted by the services", () => {
    for (const metric of metricsIn(read("deploy/monitoring/enterprise-alerts.yml"))) assert.ok(known(metric), `an alert reads ${metric}, which no service emits`);
  });

  test("the worker is scraped on the port it serves, with the same token as the API", () => {
    const scrape = read("deploy/monitoring/enterprise-scrape.yml");
    const worker = scrape.slice(scrape.indexOf("job_name: helix-worker"));
    assert.match(worker, /regex: helix-worker/);
    assert.match(worker, /regex: "9464"/);
    assert.match(worker, /credentials_file: \/etc\/prometheus\/helix-metrics\/token/);
    const deployment = read("deploy/kubernetes/enterprise/base/worker-deployment.yaml");
    assert.match(deployment, /containerPort: 9464/);
    assert.match(deployment, /name: JOB_WORKER_METRICS_PORT\s+value: "9464"/);
    assert.match(read("deploy/kubernetes/enterprise/base/networkpolicy.yaml"), /name: allow-monitoring-to-worker[\s\S]*port: 9464/);
  });

  test("each new alert has a unit test", () => {
    const rules = read("deploy/monitoring/enterprise-alerts.yml");
    const tests = read("deploy/monitoring/enterprise-alerts.test.yml");
    for (const name of ["HelixWorkerDown", "HelixWorkerSaturated"]) {
      assert.ok(rules.includes(`alert: ${name}`));
      assert.ok(tests.includes(`alertname: ${name}`), `${name} has no unit test`);
    }
  });
});

describe("log pipeline", () => {
  const vector = read("deploy/monitoring/logging/vector.yaml");

  test("it reads only the Helix namespaces and ships to Loki with bounded labels", () => {
    assert.match(vector, /helix-shared,helix-dedicated,helix-onprem/);
    assert.match(vector, /type: loki/);
    const labels = vector.slice(vector.indexOf("labels:"), vector.indexOf("buffer:"));
    assert.deepEqual([...labels.matchAll(/^\s{6}(\w+):/gm)].map((m) => m[1]).sort(), ["app", "level", "namespace"]);
  });

  test("credentials never reach the log store, and probes are dropped", () => {
    for (const field of ["authorization", "token", "password"]) assert.ok(vector.includes(`del(.${field})`), field);
    assert.match(vector, /\/health/);
    assert.match(vector, /\/metrics/);
  });

  test("a full disk buffer drops new lines instead of blocking the application", () => {
    assert.match(vector, /when_full: drop_newest/);
  });
});
