// What the factory home needs to draw places (D16): their light colours and words, the outline as a box the camera can fit, and whether this device
// draws 3D (WebGL2 and a quick speed check; the customer's home.view setting can force flat or 3D).
import { GAME_TOKENS } from "../ui/theme.ts";

export type PlaceLight = "ok" | "attention" | "alert";
export const LIGHT_COLOR: Record<PlaceLight, string> = { ok: GAME_TOKENS.ok, attention: GAME_TOKENS.attention, alert: GAME_TOKENS.alert };

export interface PlaceOutline { x0: number; y0: number; x1: number; y1: number }
export interface PlaceView {
  key: string; name: string; restricted: boolean; outline: PlaceOutline | null; outline_from: "area" | "derived" | null;
  light: PlaceLight; light_word: string; why: string; quest_count: number; sent_back?: number; sent_back_waiting?: number; top_quest: any; helper: { name: string; color: string }; route: string; say: string;
}

/** How many quotes are sent back to you, in words ("2 quotes sent back to you"); empty when none. */
export const sentBackWords = (n: number | undefined) => (n && n > 0 ? `${n} ${n === 1 ? "quote" : "quotes"} sent back to you` : "");

/** For the Sales head: how many quotes are sent back and still waiting for changes, in words; empty when none. */
export const waitingWords = (n: number | undefined) => (n && n > 0 ? `${n} ${n === 1 ? "quote" : "quotes"} sent back, waiting for changes` : "");

/** A place's spoken name, the same on the 3D floor, the flat map and the list: its light, its quests, the quotes sent back to you, and (for the Sales head) those waiting. */
export function placeLabel(p: Pick<PlaceView, "name" | "light_word" | "quest_count" | "sent_back" | "sent_back_waiting">): string {
  const parts = [p.quest_count ? `${p.quest_count} quest${p.quest_count === 1 ? "" : "s"}` : "", sentBackWords(p.sent_back), waitingWords(p.sent_back_waiting)].filter(Boolean);
  return `${p.name}: ${p.light_word}${parts.length ? `, ${parts.join(", ")}` : ""}`;
}

/** A place's outline as a layout-like object (centre, size), for the camera's fit. */
export const outlineBox = (o: PlaceOutline) => ({ x: (o.x0 + o.x1) / 2, y: (o.y0 + o.y1) / 2, w: Math.max(0.5, o.x1 - o.x0), d: Math.max(0.5, o.y1 - o.y0), r: 0, h: 2 });

/** WebGL2 is there and drawing is not hopelessly slow (a software renderer or a very weak machine). */
export function canDraw3D(win: any = typeof window === "undefined" ? null : window): boolean {
  if (!win?.document) return false;
  if (/jsdom/i.test(String(win.navigator?.userAgent ?? ""))) return false; // a test browser has no WebGL
  try {
    const canvas = win.document.createElement("canvas");
    const gl = canvas.getContext("webgl2");
    if (!gl) return false;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)).toLowerCase();
    if (/swiftshader|llvmpipe|software|microsoft basic render/.test(renderer)) return false;
    const weak = (win.navigator?.hardwareConcurrency ?? 8) <= 2 || (win.navigator?.deviceMemory ?? 8) <= 2;
    return !weak;
  } catch { return false; }
}

/** The view the home starts in: the setting wins; on auto, phones start flat (with "Show in 3D") and other devices draw 3D when they can. */
export function startView(setting: string | undefined, layout: "laptop" | "tablet" | "phone", can3d: boolean): "3d" | "flat" {
  if (setting === "flat") return "flat";
  if (setting === "3d") return can3d ? "3d" : "flat";
  if (layout === "phone") return "flat";
  return can3d ? "3d" : "flat";
}
