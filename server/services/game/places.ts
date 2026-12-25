// The ten places (00b rule 9): one per department, plus the Control room. Names, helpers and colours are tenant settings with these defaults; which place a
// piece of work belongs to is decided from the module that raised it (places.json), so every screen puts the same work in the same place.
import { readFileSync } from "node:fs";
import { resolveConfigAsync } from "../config.js";

type Db = any;
export interface PlaceDef { key: string; name: string; helper_name: string; helper_color: string; route: string; tower: string | null; resource?: string }
const DEF = JSON.parse(readFileSync(new URL("./places.json", import.meta.url), "utf8"));

export const PLACES: PlaceDef[] = DEF.places;
export const PLACE_KEYS: string[] = PLACES.map((p) => p.key);
export const CONTROL_ROOM = DEF.control_room as { key: string; name: string; route: string };
const BY_HOME: Record<string, string> = DEF.by_home;
const BY_SOURCE: Record<string, string> = DEF.by_source;
const ALERT_PLACES: Array<{ match: string; place: string }> = DEF.alert_places;
const COLOR = /^#[0-9a-f]{6}$/i;

export const isPlace = (key: unknown): key is string => typeof key === "string" && PLACE_KEYS.includes(key);

/** The place of a persona's home (homes.json key); the workspace home falls back to the Planning tower. */
export function placeOfHome(homeKey: string | null | undefined): string {
  return BY_HOME[String(homeKey ?? "home")] ?? "planning";
}

/** The place of a source module or record kind ("procurement.requisition", "quality_action", ...); `fallback` when none is named. */
export function placeOfSource(source: string, fallback = "planning"): string {
  if (BY_SOURCE[source]) return BY_SOURCE[source];
  const prefix = Object.keys(BY_SOURCE).find((k) => source.startsWith(`${k}.`) || source.startsWith(k));
  return prefix ? BY_SOURCE[prefix] : fallback;
}

/** The place a plan alert belongs to, from what caused it (a late supplier is the Buying gate's, a machine down the Shop floor's). */
export function placeOfAlert(alert: { cause?: string | null; title?: string | null; impacted?: any }): string {
  const text = `${alert.cause ?? ""} ${alert.title ?? ""}`.toLowerCase();
  const lateSupply = (alert.impacted?.shortages ?? []).some((s: any) => s?.note);
  if (lateSupply) return "buying";
  for (const rule of ALERT_PLACES) if (!rule.match || new RegExp(rule.match, "i").test(text)) return rule.place;
  return "planning";
}

/** A place as the customer named it: places.<key>.name, .helper_name and .helper_color, else the defaults. */
export async function placeSettings(db: Db, tenantId: number): Promise<Record<string, PlaceDef>> {
  const get = async (key: string) => {
    try { return String((await resolveConfigAsync(db, key, { tenantId })).value ?? "").trim(); } catch { return ""; }
  };
  const out: Record<string, PlaceDef> = {};
  for (const p of PLACES) {
    const name = await get(`places.${p.key}.name`);
    const helper = await get(`places.${p.key}.helper_name`);
    const color = await get(`places.${p.key}.helper_color`);
    out[p.key] = { ...p, name: name || p.name, helper_name: helper || p.helper_name, helper_color: COLOR.test(color) ? color : p.helper_color };
  }
  return out;
}

export interface HelperSettings { enabled: boolean; style: "characters" | "plain"; renaming: boolean; places: Array<{ key: string; name: string; helper_name: string; helper_color: string }> }

/** What every helper card needs (D17): whether helpers are on, their style, whether renaming is allowed, and each place's helper. */
export async function helperSettings(db: Db, tenantId: number): Promise<HelperSettings> {
  const get = async (key: string, fallback: string) => {
    try { return String((await resolveConfigAsync(db, key, { tenantId })).value ?? fallback); } catch { return fallback; }
  };
  const on = (v: string) => !["0", "false", "off", "no", ""].includes(v.trim().toLowerCase());
  const named = await placeSettings(db, tenantId);
  return {
    enabled: on(await get("helpers.enabled", "1")),
    style: (await get("helpers.style", "characters")).trim().toLowerCase() === "plain" ? "plain" : "characters",
    renaming: on(await get("helpers.renaming", "0")),
    places: PLACES.map((p) => ({ key: p.key, name: named[p.key].name, helper_name: named[p.key].helper_name, helper_color: named[p.key].helper_color })),
  };
}

/** The colours a helper may take: the game palette's own (00b rule 8) and the ten defaults. */
export const HELPER_PALETTE = ["#4F8CFF", "#F5B83D", "#34D399", "#FBBF24", "#F87171", ...PLACES.map((p) => p.helper_color)];

/**
 * Rename helpers and pick their colours (D17): only when the customer allows renaming (helpers.renaming), names of 1 to 40 characters, colours from the game
 * palette. Writes the tenant settings through the settings service (which audits the change).
 */
export function helperPatch(body: any, renaming: boolean): Record<string, string> {
  if (!renaming) throw Object.assign(new Error("Renaming helpers is switched off. Turn on helpers.renaming in the settings first."), { status: 409 });
  const out: Record<string, string> = {};
  for (const item of Array.isArray(body?.helpers) ? body.helpers : []) {
    const key = String(item?.key ?? "");
    if (!PLACE_KEYS.includes(key)) throw Object.assign(new Error(`${key || "(none)"} is not a place`), { status: 422 });
    if (item.helper_name != null) {
      const name = String(item.helper_name).trim();
      if (!name || name.length > 40) throw Object.assign(new Error("A helper's name is 1 to 40 characters"), { status: 422 });
      out[`places.${key}.helper_name`] = name;
    }
    if (item.helper_color != null) {
      const color = String(item.helper_color).toUpperCase();
      if (!HELPER_PALETTE.map((c) => c.toUpperCase()).includes(color)) throw Object.assign(new Error("Pick a colour from the game palette"), { status: 422 });
      out[`places.${key}.helper_color`] = color;
    }
  }
  if (!Object.keys(out).length) throw Object.assign(new Error("Nothing to change"), { status: 400 });
  return out;
}
