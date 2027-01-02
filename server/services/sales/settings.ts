// What a customer can set for quotes (all of it in the settings screen, none in code): currency, numbering, overhead, margins, the approval limit,
// how long a quote is valid, the safety margin on promised dates and the printout template.
import { resolveConfigAsync } from "../config.js";

type Db = any;

export interface SalesSettings {
  currency: string;
  number_prefix: string;
  number_digits: number;
  overhead_percent: number;
  target_margin_percent: number;
  min_margin_percent: number;
  approval_limit: number;
  self_approval: boolean;
  reminder_gap_hours: number;
  valid_days: number;
  promise_buffer_days: number;
  promise_horizon_days: number;
  quote_template: QuoteTemplate;
}
export interface QuoteTemplate { title: string; intro: string; terms: string[]; footer: string; show_promise: boolean }

const KEYS = ["currency", "number_prefix", "number_digits", "overhead_percent", "target_margin_percent", "min_margin_percent", "approval_limit", "self_approval", "reminder_gap_hours", "valid_days", "promise_buffer_days", "promise_horizon_days", "quote_template"] as const;

export async function getSalesSettings(db: Db, tenantId: number): Promise<SalesSettings> {
  const out: Record<string, any> = {};
  for (const k of KEYS) out[k] = (await resolveConfigAsync(db, `sales.${k}`, { tenantId })).value;
  const t = out.quote_template && typeof out.quote_template === "object" ? out.quote_template : {};
  out.quote_template = {
    title: String(t.title ?? "Quotation"),
    intro: String(t.intro ?? ""),
    terms: Array.isArray(t.terms) ? t.terms.map(String) : [],
    footer: String(t.footer ?? ""),
    show_promise: t.show_promise !== false,
  };
  for (const k of ["number_digits", "overhead_percent", "target_margin_percent", "min_margin_percent", "approval_limit", "reminder_gap_hours", "valid_days", "promise_buffer_days", "promise_horizon_days"]) out[k] = Number(out[k]);
  out.self_approval = [true, 1, "1", "true"].includes(out.self_approval);
  return out as SalesSettings;
}
