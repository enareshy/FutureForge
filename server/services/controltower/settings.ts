// The control tower's limits are the customer's settings (controltower.*), never numbers in the code.
import { resolveConfigAsync } from "../config.js";

type Db = any;
export interface TowerSettings { window_days: number; amber_days: number; red_days: number; look_ahead_days: number; external_system: string }

async function num(db: Db, tenant: number, key: string, fallback: number): Promise<number> {
  try { const v = Number((await resolveConfigAsync(db, key, { tenantId: tenant })).value); return Number.isFinite(v) ? v : fallback; } catch { return fallback; }
}
async function text(db: Db, tenant: number, key: string, fallback: string): Promise<string> {
  try { const v = String((await resolveConfigAsync(db, key, { tenantId: tenant })).value ?? "").trim(); return v || fallback; } catch { return fallback; }
}

export async function getTowerSettings(db: Db, tenant: number): Promise<TowerSettings> {
  const amber = await num(db, tenant, "controltower.amber_days", 1);
  const red = Math.max(amber, await num(db, tenant, "controltower.red_days", 3));
  return {
    window_days: await num(db, tenant, "controltower.window_days", 30),
    amber_days: amber,
    red_days: red,
    look_ahead_days: await num(db, tenant, "controltower.look_ahead_days", 14),
    external_system: await text(db, tenant, "controltower.external_system", "Teamcenter"),
  };
}
