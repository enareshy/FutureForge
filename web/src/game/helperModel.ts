// The helpers' side of an AI suggestion (D17). A suggestion is an AI action (the assistant's proposed action) or an agent approval; this file decides only
// how it is said: which helper says it (agentPlaces.json), how sure it is (only from what the agent returned), what it touches, how its Yes is worded,
// and whether this person may say yes. Approving and applying are the AI service's own endpoints, unchanged.
import RULES from "./agentPlaces.json";

export interface HelperInfo { key: string; name: string; helper_name: string; helper_color: string }
export interface HelperSettings { enabled: boolean; style: "characters" | "plain"; renaming: boolean; places: HelperInfo[] }
export const NEUTRAL: HelperInfo = { key: "", name: "FutureForge", helper_name: "FutureForge helper", helper_color: "#94A3B8" };

/** The place whose helper says this suggestion, or null (the neutral helper). */
export function placeOfAction(a: { action_type?: string; tool_code?: string } | null | undefined): string | null {
  const type = String(a?.action_type ?? a?.tool_code ?? "").toLowerCase();
  if (!type) return null;
  const hit = (RULES as any).rules.find((r: any) => type.startsWith(r.prefix));
  return hit ? hit.place : null;
}

/** The helper of a place by the customer's settings, or the neutral helper. */
export function helperFor(place: string | null, settings: HelperSettings | null): HelperInfo {
  if (!place || !settings) return NEUTRAL;
  return settings.places.find((p) => p.key === place) ?? NEUTRAL;
}

/**
 * "How sure": built only from what the agent returned. A confidence (0..1 or a percentage), a check it says it made, or simulated runs; none of them, none.
 */
export function howSure(a: any): string | null {
  const args = a?.arguments ?? a?.evidence ?? {};
  const ev = args?.evidence ?? {};
  const runs = ev.runs ?? args.runs;
  const onTime = ev.on_time_runs ?? args.on_time_runs;
  if (Number.isFinite(Number(runs)) && Number.isFinite(Number(onTime))) return `${Number(onTime)} of ${Number(runs)} simulated runs`;
  const c = Number(args.confidence ?? ev.confidence ?? a?.confidence);
  if (Number.isFinite(c) && c > 0) return `${Math.round(c <= 1 ? c * 100 : c)}% sure`;
  const checked = args.checked_against ?? ev.checked_against;
  if (typeof checked === "string" && checked.trim()) return `checked against the ${checked.trim()}`;
  return null;
}

/** What the suggestion touches, as links to the records (from its target and the evidence's records). */
export function touches(a: any): Array<{ label: string; to: string | null }> {
  const out: Array<{ label: string; to: string | null }> = [];
  const add = (label: string, to: string | null) => { if (label && !out.some((x) => x.label === label)) out.push({ label, to }); };
  const target = String(a?.target ?? "");
  const m = /^([a-z_]+):(.+)$/.exec(target);
  if (m) add(`${m[1].replace(/_/g, " ")} ${m[2]}`, linkOf(m[1], m[2]));
  for (const r of a?.arguments?.evidence?.records ?? []) if (r?.type && r?.id != null) add(r.label ?? `${String(r.type).replace(/_/g, " ")} ${r.id}`, linkOf(String(r.type), String(r.id)));
  return out;
}
const LINKS: Record<string, (id: string) => string> = {
  change_order: () => "/change", change_request: () => "/change", quality_issue: () => "/manufacturing-quality", purchase_order: (id) => `/procurement/orders?order=${encodeURIComponent(id)}`,
  proc_order: (id) => `/procurement/orders?order=${encodeURIComponent(id)}`, work_order: () => "/production", plan_preview: (id) => `/planning/previews?focus=${encodeURIComponent(id)}`,
  customer_order: (id) => `/orders/${encodeURIComponent(id)}`, plan_alert: (id) => `/events/${encodeURIComponent(id)}`,
};
function linkOf(type: string, id: string): string | null { return LINKS[type]?.(id) ?? null; }

/** The Yes button says the act: the agent's own wording when it gave one, else "Yes, " and the suggestion in lower case. */
export function yesLabel(a: any): string {
  const own = a?.arguments?.yes_label;
  if (typeof own === "string" && own.trim()) return own.trim();
  const s = String(a?.summary ?? a?.expected_effect ?? "do it").trim().replace(/\.$/, "");
  return `Yes, ${s.charAt(0).toLowerCase()}${s.slice(1)}`;
}

/** Why there is no Yes: it expired, it is the person's own request, or it is not waiting for a decision. Null when the person may say yes. */
export function noYesBecause(a: any, me: { username?: string } | null, now = new Date()): string | null {
  if (a?.expires_at && new Date(a.expires_at).getTime() < now.getTime()) return "This suggestion has expired.";
  if (me?.username && a?.requested_by_name && a.requested_by_name === me.username) return "You asked for this yourself, so someone else decides it.";
  if (!["proposed", "approved", "pending"].includes(String(a?.status ?? ""))) return `This suggestion is ${String(a?.status ?? "closed").replace(/_/g, " ")}.`;
  return null;
}

/** A refusal from the server in plain words, with its own reason. */
export function refusalWords(err: any): string {
  const reason = String(err?.message ?? err?.detail ?? "").trim();
  if (err?.status === 403) return `You may not do this${reason ? `: ${reason}` : "."}`;
  if (err?.status === 409) return `It changed before your yes reached it${reason ? `: ${reason}` : "."}`;
  if (err?.status === 410) return "This suggestion has expired.";
  return reason || "That could not be done.";
}
