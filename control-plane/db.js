import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const SCHEMA = readFileSync(fileURLToPath(new URL("./schema.sql", import.meta.url)), "utf8");

/** A pool for the control-plane database (CONTROL_PLANE_DATABASE_URL, or the usual PG* variables). */
export function createPool(env = process.env, overrides = {}) {
  const connectionString = env.CONTROL_PLANE_DATABASE_URL;
  return new pg.Pool({ ...(connectionString ? { connectionString } : {}), max: Number(env.CONTROL_PLANE_DB_POOL || 5), ...overrides });
}

export async function migrate(pool) {
  await pool.query(SCHEMA);
}

export async function tx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
