// The quest log's client side (D15). The server merges every module's waiting work into quests; the AI service's agent approvals are read by the browser
// (as My work reads them) and added here as kind "suggestion". Actions run exactly as My work runs them: the same method and path the owning module offers.
import { fromAgentApproval } from "../mywork/model.js";

export type QuestKind = "event" | "decision" | "task" | "suggestion" | "info";
export interface QuestAction { id: string; label: string; method?: string; path?: string; body?: Record<string, unknown>; comment?: "optional" | "required"; comment_field?: string; confirm?: boolean; agent?: "approve" | "reject" }
export interface Quest {
  key: string; kind: QuestKind; place: string; title: string; impact: string; due_at: string | null; severity: "act" | "look" | "ok"; reward: number;
  progress: { cleared: number; remaining: number; share: number } | null; actions: QuestAction[];
  source: { module: string; type: string; id: string | number; link: string | null }; thread_ref: { type: string; id: string | number; orders?: string[] } | null;
  agent?: any;
}

/** Events first, then what is due soonest (undated last), then the bigger reward: the same order as the server (server/services/quests). */
export function questOrder(a: Quest, b: Quest): number {
  const ev = Number(b.kind === "event") - Number(a.kind === "event");
  if (ev) return ev;
  const rank: Record<string, number> = { act: 0, look: 1, ok: 2 };
  if (a.kind === "event" && rank[a.severity] !== rank[b.severity]) return rank[a.severity] - rank[b.severity];
  const da = a.due_at ? Date.parse(a.due_at) : Number.POSITIVE_INFINITY;
  const dbt = b.due_at ? Date.parse(b.due_at) : Number.POSITIVE_INFINITY;
  if (da !== dbt) return da < dbt ? -1 : 1;
  return b.reward - a.reward || a.title.localeCompare(b.title);
}

/** An AI agent approval as a quest of kind "suggestion": the same item and actions My work shows (fromAgentApproval), said by the place's helper. */
export function suggestionQuest(a: any, { me, place, perItem = 1 }: { me: any; place: string; perItem?: number }): Quest {
  const item = fromAgentApproval(a, { me });
  return {
    key: item.key,
    kind: "suggestion",
    place,
    title: item.title,
    impact: item.description || "",
    due_at: item.due_at,
    severity: item.overdue ? "act" : item.due_soon ? "look" : "ok",
    reward: perItem,
    progress: null,
    actions: item.actions,
    source: { module: "ai", type: "agent_approval", id: item.source_id, link: item.link },
    thread_ref: item.reference ? { type: item.reference.type, id: item.reference.id } : null,
    agent: a,
  };
}

/** The request for one quest action: the module's own method and path, with the person's comment under the name the module reads (comment or reason). */
export function questRequest(action: QuestAction, comment = ""): { method: string; path: string; body?: Record<string, unknown> } {
  const body: Record<string, unknown> = { ...(action.body ?? {}) };
  if (comment.trim()) body[action.comment_field ?? "comment"] = comment.trim();
  const method = action.method ?? "POST";
  return { method, path: action.path ?? "", body: method === "GET" ? undefined : body };
}

/** A GET action of a quest is a screen to open, not a call. */
export const opensScreen = (a: QuestAction) => (a.method ?? "POST") === "GET" && !!a.path && a.path.startsWith("/") && !a.path.startsWith("/api/");
