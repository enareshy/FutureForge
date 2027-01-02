// Places (D16): the ten departments of a site as places in the factory view. For each place: its name, helper and colour (tenant settings), its outline on
// the floor (a painted area marked with the department, or derived from what is linked to it), its light and the reason (the control tower department it
// matches, so the home and the department screens never disagree), how many quests wait there and the top one (the D15 feed, with the person's own
// permissions), the place's main screen, and one plain sentence. Nothing here decides or stores anything; every number comes from the module that owns it.
import { queryAllAsync, queryOneAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { resolveConfigAsync } from "../config.js";
import { hasAnyAccess } from "../access-control/engine.js";
import { controlTower } from "../controltower/tower.ts";
import { layoutSites, homeSceneLayout } from "../mes-core/layouts.ts";
import { questsFor, type Quest } from "../quests/index.ts";
import { PLACES, placeSettings } from "../game/places.ts";
import { placeOutlines, type LayoutObject, type Outline } from "../../../shared/layout/geometry.ts";

type Db = any;
export type PlaceLight = "ok" | "attention" | "alert";
const LIGHT_OF_TOWER: Record<string, PlaceLight> = { green: "ok", amber: "attention", red: "alert" };
export const LIGHT_WORDS: Record<PlaceLight, string> = { ok: "All good", attention: "Needs a look", alert: "Needs action" };

/**
 * Which department a drawn thing belongs to when no area is painted for it. A work centre or stock location may name its department in its own record
 * (metadata_json.department, one of the ten keys); otherwise machines are the Shop floor's, storage the Stores', an inspection bench the Quality lab's, and a
 * dock the Receiving dock's (the Shipping yard's when it is marked or named for shipping).
 */
export function departmentOfObject(o: LayoutObject, named: Map<number, string>): string | null {
  if (o.work_centre_id && named.has(Number(o.work_centre_id))) return named.get(Number(o.work_centre_id))!;
  if (o.item === "inspection_bench") return "quality";
  if (o.type === "machine" || o.type === "workstation") return o.work_centre_id ? "shop_floor" : null;
  if (o.type === "storage") return "stores";
  if (o.type === "dock") return o.props?.dock === "shipping" || /ship|dispatch|outbound/i.test(o.name ?? "") ? "shipping" : "receiving";
  return null;
}

async function setting(db: Db, tenant: number, key: string): Promise<string> {
  try { return String((await resolveConfigAsync(db, key, { tenantId: tenant })).value ?? "").trim(); } catch { return ""; }
}

/** The site the home shows: the one asked for, the customer's home.site setting, or the first site with a published layout (else the first site). */
export async function homeSite(db: Db, tenant: number, ref?: unknown): Promise<{ id: number; code: string; name: string; published: boolean } | null> {
  const sites = (await layoutSites(db, tenant)).items as any[];
  const wanted = ref != null && ref !== "" ? String(ref) : await setting(db, tenant, "home.site");
  const pick = (wanted && sites.find((s) => String(s.id) === wanted || s.code === wanted)) || sites.find((s) => s.published) || sites[0] || null;
  return pick ? { id: pick.id, code: pick.code, name: pick.name, published: Boolean(pick.published) } : null;
}

export interface Place {
  key: string; name: string; restricted: boolean;
  outline: Outline | null; outline_from: "area" | "derived" | null;
  light: PlaceLight; light_word: string; why: string;
  quest_count: number; sent_back: number; sent_back_waiting?: number; top_quest: Pick<Quest, "key" | "kind" | "title" | "impact" | "actions" | "source" | "reward" | "thread_ref"> | null;
  helper: { name: string; color: string }; route: string; say: string;
}

export async function placesFor(db: Db, tenantId: number, actor: { id: number; [k: string]: any }, { site: siteRef }: { site?: unknown } = {}) {
  const tenant = Number(tenantId);
  if (!tenant) throw new HttpError(409, "Select a customer to see your factory");
  // one after another: the readers share the request's database connection, and a reader that fails under load would only show as missing work
  const named = await placeSettings(db, tenant);
  const site = await homeSite(db, tenant, siteRef);
  const tower = await controlTower(db, tenant, actor);
  const feed = await questsFor(db, tenant, actor);
  const tiles = new Map<string, any>((tower.departments as any[]).map((t) => [t.key, t]));

  // the outlines: from the published layout of the site, with the departments the factory records name
  let outlines = new Map<string, { outline: Outline | null; from: "area" | "derived" | null }>();
  let layoutInfo: any = null;
  if (site?.published) {
    const layout = await homeSceneLayout(db, tenant, site.id);
    if (layout) {
      const wcs = await queryAllAsync(db, "SELECT id, metadata_json FROM mes_factory_nodes WHERE tenant_id = ?", [tenant]);
      const namedDept = new Map<number, string>();
      for (const w of wcs) { try { const d = JSON.parse(w.metadata_json || "{}")?.department; if (PLACES.some((p) => p.key === d)) namedDept.set(Number(w.id), d); } catch { /* not JSON: no department */ } }
      const found = placeOutlines({ units: layout.units, grid: layout.grid, floor: layout.floor, objects: layout.objects }, (o) => departmentOfObject(o, namedDept));
      outlines = new Map(found.map((p) => [p.key, { outline: p.outline, from: p.from }]));
      layoutInfo = { id: layout.id, version: layout.version, floor: layout.floor };
    }
  }

  // a place with no tower department is restricted by its own resource (places.json), the same "may read" rule
  const readable = new Map<string, boolean>();
  for (const def of PLACES) if (!def.tower && def.resource) readable.set(def.key, Boolean(await hasAnyAccess(db, actor, { tenantId: tenant, resource: def.resource, action: "read" })));

  // for the Sales head: how many quotes are sent back and still waiting for changes (not their quest: the maker's)
  let waitingQuotes: number | null = null;
  try { waitingQuotes = (await (await import("../sales/quotes.ts")).sentBackCounts(db, tenant, actor)).waiting; } catch { waitingQuotes = null; }

  const byPlace = new Map<string, Quest[]>();
  for (const q of feed.items as Quest[]) byPlace.set(q.place, [...(byPlace.get(q.place) ?? []), q]);

  const places: Place[] = PLACES.map((def) => {
    const p = named[def.key];
    const tile = def.tower ? tiles.get(def.tower) : null;
    const quests = byPlace.get(def.key) ?? [];
    const top = quests[0] ?? null;
    const at = outlines.get(def.key) ?? { outline: null, from: null };
    const base = { key: def.key, name: p.name, outline: at.outline, outline_from: at.from, helper: { name: p.helper_name, color: p.helper_color }, route: def.route };
    // a department the person may not read: the place is on the map, with no numbers and nothing to do (the tower's rule)
    if (tile?.restricted || readable.get(def.key) === false) return { ...base, restricted: true, light: "ok", light_word: "Not shared with you", why: "Not shared with you.", quest_count: 0, sent_back: 0, top_quest: null, say: "This department is not shared with you." };
    // the light: the control tower's for the department, made worse (never better) by what waits there: an event or an urgent quest needs action,
    // something to look at needs a look. A place without a tower department takes its light from its quests alone.
    const fromQuests: PlaceLight = quests.some((q) => q.kind === "event" || q.severity === "act") ? "alert" : quests.some((q) => q.severity === "look") ? "attention" : "ok";
    const fromTower: PlaceLight = tile ? (LIGHT_OF_TOWER[tile.light] ?? "ok") : "ok";
    const order: PlaceLight[] = ["ok", "attention", "alert"];
    const light: PlaceLight = order[Math.max(order.indexOf(fromTower), order.indexOf(fromQuests))];
    const why: string = tile ? tile.why : quests.length ? `${quests.length} quest${quests.length === 1 ? "" : "s"} waiting.` : "Nothing is waiting.";
    const topQuest = top ? { key: top.key, kind: top.kind, title: top.title, impact: top.impact, actions: top.actions, source: top.source, reward: top.reward, thread_ref: top.thread_ref } : null;
    // the helper's sentence: the top quest when something needs attention (its impact only when the title does not already say it), else the tower's reason
    const impactNew = top?.impact && !top.title.toLowerCase().includes(top.impact.toLowerCase().replace(/^customer orders? /, "")) ? top.impact : "";
    const say = top && (top.kind === "event" || light !== "ok") ? (impactNew ? `${top.title}. ${impactNew}.` : `${top.title}.`) : why;
    // the quotes sent back to this person that wait here (the Sales office), counted as the Sales menu and the quote list count them
    const sentBack = quests.filter((q) => q.source?.module === "my_work" && q.source?.type === "sales_quote_sent_back").length;
    const waiting = def.key === "sales" && waitingQuotes != null ? { sent_back_waiting: waitingQuotes } : {};
    return { ...base, restricted: false, light, light_word: LIGHT_WORDS[light], why, quest_count: quests.length, sent_back: sentBack, ...waiting, top_quest: topQuest, say };
  });

  return {
    site,
    layout: layoutInfo,
    places,
    team_goal: { on_time: tower.headline?.on_time_delivery ?? null },
    points_today: null as number | null,
  };
}

/** How the home draws the factory: 3D where the device can (auto), always flat, or always 3D (tenant setting home.view). */
export async function homeView(db: Db, tenantId: number): Promise<"auto" | "flat" | "3d"> {
  const v = (await setting(db, Number(tenantId), "home.view")).toLowerCase();
  return v === "flat" || v === "3d" ? v : "auto";
}

/** Is this a person the home shows the factory to? Any signed-in person of the customer; the places inside apply their own permissions. */
export async function siteCount(db: Db, tenantId: number): Promise<number> {
  return Number((await queryOneAsync(db, "SELECT count(*) AS n FROM mes_factory_nodes WHERE tenant_id = ? AND node_type = 'SITE'", [Number(tenantId)]))?.n ?? 0);
}
