// The simple shell (D2): what one person's front page and menu hold. It follows the persona (its home_key), is data
// (shell.json: at most 7 menu entries and 5 cards per persona) and shows only what the customer uses and the person may read.
import { readFileSync } from "node:fs";
import { queryOneAsync } from "../../db-async.js";
import { resolveConfigAsync } from "../config.js";
import { CARDS, mayRead, type CardContext } from "./cards.ts";
import { homeOf } from "./index.ts";

type Db = any;
const SHELL = JSON.parse(readFileSync(new URL("./shell.json", import.meta.url), "utf8"));

export const shellLimits = (): { menu: number; cards: number } => SHELL.limits;
export const shellProfiles = (): Record<string, { menu: Array<{ to: string; label: string }>; cards: string[] }> => SHELL.profiles;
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
  const profile = SHELL.profiles[home.home_key] ?? SHELL.profiles.home;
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
  const missions = await CARDS.find((c) => c.key === "tasks_waiting")!.value(ctx).catch(() => ({ value: 0 }));
  const alerts = await CARDS.find((c) => c.key === "alerts_unread")!.value(ctx).catch(() => ({ value: 0 }));
  return {
    persona: home.persona ? { code: home.persona.code, name: home.persona.name } : null,
    home_key: home.home_key,
    home_path: home.home_path,
    menu: profile.menu.slice(0, SHELL.limits.menu),
    cards,
    missions: { count: Number(missions.value) || 0, to: "/workflows" },
    alerts: { count: Number(alerts.value) || 0, to: "/notifications" },
    brand: await brandOf(db, tenantId),
  };
}
