// Control plane process:  node control-plane/index.js
//   CONTROL_PLANE_DATABASE_URL   its own Postgres database (or the PG* variables)
//   CONTROL_PLANE_ADMIN_TOKEN    bearer token for /v1/admin (without it the admin API answers 503)
//   CONTROL_PLANE_CELL_CREDENTIALS | _FILE   {"<cell code>": {"username": "...", "password": "..."}}
//   CONTROL_PLANE_RECONCILE_SECONDS          retry pass interval (default 300, 0 = off)
//   PORT                                     default 3100
import { readFileSync } from "node:fs";
import { createPool, migrate } from "./db.js";
import { createCellClient, loadCellCredentials } from "./cell-client.js";
import { createControlPlane } from "./service.js";
import { createControlPlaneApp } from "./app.js";

const env = process.env;
const pool = createPool(env);
await migrate(pool);

const credentials = loadCellCredentials(env, (path) => readFileSync(path, "utf8"));
const clients = new Map();
const service = createControlPlane({
  pool,
  cellClientFor: (cell) => {
    const key = `${cell.code}|${cell.api_url}`;
    if (!clients.has(key)) clients.set(key, createCellClient({ cell, credentials: credentials[cell.code] }));
    return clients.get(key);
  },
});

const app = createControlPlaneApp({ service, env });
const port = Number(env.PORT || 3100);
const server = app.listen(port, () => console.log(`[control-plane] listening on ${port}`));

const every = Number(env.CONTROL_PLANE_RECONCILE_SECONDS ?? 300);
let timer = null;
if (every > 0) {
  timer = setInterval(() => {
    service.reconcile().then(
      (out) => out.errors && console.warn("[control-plane] reconcile", out),
      (err) => console.error("[control-plane] reconcile failed", err.message)
    );
  }, every * 1000);
  timer.unref();
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    if (timer) clearInterval(timer);
    server.close(() => pool.end().finally(() => process.exit(0)));
  });
}
