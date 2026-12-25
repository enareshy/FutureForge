// The view each person chose: "factory" (the game-first UI, the default) or "classic" (the full sidebar menu). Only the person themself reads and
// writes their own choice; the shell response carries it so the app opens in the right view on any device.
import { queryOneAsync, runAsync } from "../../db-async.js";
import { HttpError } from "../../validation.js";
import { publishGameEvent } from "../game/events.ts";

type Db = any;
export const VIEW_MODES = ["factory", "classic"] as const;
export type ViewMode = (typeof VIEW_MODES)[number];
export const DEFAULT_VIEW_MODE: ViewMode = "factory";

export async function viewModeOf(db: Db, tenantId: number, userId: number): Promise<ViewMode> {
  const row = await queryOneAsync(db, "SELECT mode FROM user_view_modes WHERE tenant_id = ? AND user_id = ?", [tenantId, userId]);
  return VIEW_MODES.includes(row?.mode) ? row.mode : DEFAULT_VIEW_MODE;
}

export async function chooseViewMode(db: Db, tenantId: number, actor: any, mode: unknown): Promise<{ view_mode: ViewMode }> {
  if (typeof mode !== "string" || !VIEW_MODES.includes(mode as ViewMode)) throw new HttpError(422, "mode must be factory or classic");
  await runAsync(
    db,
    "INSERT INTO user_view_modes (tenant_id, user_id, mode) VALUES (?, ?, ?) ON CONFLICT (tenant_id, user_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()",
    [tenantId, Number(actor.id), mode]
  );
  await publishGameEvent(db, { eventType: "GameViewModeChosen", objectType: "user_view_mode", objectId: Number(actor.id), tenantId, payload: { user_id: Number(actor.id), mode } }, actor);
  return { view_mode: mode as ViewMode };
}
