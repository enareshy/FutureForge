// The simple shell (D2): what one person's front page and menu hold. It follows the persona (its home_key), is data
// (shell.json: at most 7 menu entries and 5 cards per persona) and shows only what the customer uses and the person may read.
import { readFileSync } from "node:fs";
import { queryOneAsync } from "../../db-async.js";
import { resolveConfigAsync } from "../config.js";
import { CARDS, alertCounts, mayRead, type CardContext } from "./cards.ts";
import { getMyWork } from "../mywork.js";
import { testEventsAllowed } from "../advanced-planning/alerts.ts";
import { PLACES, placeSettings } from "../game/places.ts";
import { homeOf } from "./index.ts";

type Db = any;
const SHELL = JSON.parse(readFileSync(new URL("./shell.json", import.meta.url), "utf8"));

export const shellLimits = (): { menu: number; cards: number } => SHELL.limits;
export type PlaceEntry = string | { key: string; to: string };
export const shellProfiles = (): Record<string, { menu: Array<{ to: string; label: string }>; cards: string[]; places?: PlaceEntry[] }> => SHELL.profiles;

/**
 * The menu of a profile (D16): Home, Quests, then the persona's places by the customer's names, at most the menu limit in all. A profile without places keeps
 * its own menu.
 */
export async function menuOf(db: Db, tenantId: number, profile: { menu: Array<{ to: string; label: string }>; places?: PlaceEntry[] }) {
  if (!profile.places?.length) return profile.menu.slice(0, SHELL.limits.menu).map((m) => ({ ...m }));
  const named = await placeSettings(db, tenantId);
  const entries = profile.places.map((e) => (typeof e === "string" ? { key: e, to: PLACES.find((p) => p.key === e)?.route ?? "/" } : e));
  return [{ to: "/", label: "Home" }, { to: "/quests", label: "Quests" }, ...entries.map((e) => ({ to: e.to, label: named[e.key]?.name ?? e.key, place: e.key }))].slice(0, SHELL.limits.menu);
}
export const cardKeys = (): string[] => CARDS.map((c) => c.key);

/** The customer's own look: name, logo and colour, from its settings (ui.brand_name, ui.logo_url, ui.accent_color). */
export async function brandOf(db: Db, tenantId: number) {
  const get = async (key: string) => {
    try { return String((await resolveConfigAsync(db, key, { tenantId })).value ?? "").trim(); } catch { return ""; }
  };
  const tenant = await queryOneAsync(db, "SELECT name FROM organizations WHERE id = $1", [tenantId]);
  const color = await get("ui.accent_color");
  const logo = await get("ui.logo_url");
  return {
    name: (await get("ui.brand_name")) || tenant?.name || "",
    logo_url: /^(https:\/\/|\/|data:image\/)/i.test(logo) ? logo : "",
    accent_color: /^#[0-9a-f]{6}$/i.test(color) ? color : "",
  };
}

/** Everything the front page and the menu of this person need, in one call. */
export async function shellOf(db: Db, tenantId: number, actor: { id: number; [k: string]: any }) {
  const home = await homeOf(db, tenantId, Number(actor.id));
  let profile = SHELL.profiles[home.home_key] ?? SHELL.profiles.home;
  // D22: a person without a persona gets the places their permissions let them read (in the places' order), so everyone has the same kind of menu
  if (!home.persona) {
    const readable: string[] = [];
    for (const p of PLACES) if (p.resource && (await mayRead(db, actor as any, p.resource))) readable.push(p.key);
    if (readable.length) profile = { ...profile, places: readable.slice(0, SHELL.limits.menu - 2) };
  }
  const ctx: CardContext = { db, tenantId, actor, today: new Date().toISOString().slice(0, 10) };
  const defs = profile.cards.slice(0, SHELL.limits.cards).map((k: string) => CARDS.find((c) => c.key === k)).filter(Boolean);
  const cards = (
    await Promise.all(
      defs.map(async (d: any) => {
        if (!(await mayRead(db, actor as any, d.resource))) return null;
        try {
          const v = await d.value(ctx);
          return { key: d.key, title: d.title, feature: d.feature, unit: d.unit, value: v.value, hint: v.hint ?? null, action: d.action };
        } catch {
          return null; // a counter that cannot be read shows nothing rather than a wrong number
        }
      })
    )
  ).filter(Boolean);
  // My missions: everything open for the person on My work (the same counts that page shows); Alerts: the one number the alert screen lists.
  const missions = await getMyWork(db, { tenantId, actor }).then((w: any) => Number(w?.counts?.open ?? 0)).catch(() => 0);
  const alerts = await alertCounts(ctx).catch(() => ({ plan: 0, unread: 0, total: 0, plan_allowed: false }));
  return {
    persona: home.persona ? { code: home.persona.code, name: home.persona.name } : null,
    home_key: home.home_key,
    home_path: home.home_path,
    menu: await menuOf(db, tenantId, profile),
    cards,
    missions: { count: missions, to: "/my-work" },
    alerts: { count: alerts.total, plan: alerts.plan, unread: alerts.unread, to: "/planning/alerts" },
    // the sample company (the customers the platform administrator named for test events): only there the sample panel is offered
    sample: await testEventsAllowed(db, Number(tenantId)).catch(() => false),
    brand: await brandOf(db, tenantId),
    // D16: the factory is the home for every persona unless the customer switched it off (home.factory)
    factory_home: await resolveConfigAsync(db, "home.factory", { tenantId }).then((r: any) => !["0", "false", "off", "no", ""].includes(String(r?.value ?? "1").trim().toLowerCase())).catch(() => true),
  };
}
