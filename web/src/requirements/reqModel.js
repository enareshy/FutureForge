import { localStamp } from "../ui/time.ts";
// Words, views and colours for the requirements screens.

export const VIEWS = [
  { key: "requirements", label: "Requirements" },
  { key: "baselines", label: "Baselines" },
  { key: "rules", label: "Rules" },
  { key: "settings", label: "Settings" },
];

/** The usual life of a requirement, drawn as steps on its page. */
export const REQ_PATH = ["DRAFT", "IN_REVIEW", "APPROVED", "RELEASED"];
export const CLOSED = ["OBSOLETE", "WITHDRAWN", "REJECTED"];

const TONE = {
  RELEASED: "good", IMPLEMENTED: "good", VERIFIED: "good", VALIDATED: "good", APPROVED: "good", ACTIVE: "good",
  DRAFT: "neutral", WORKING: "info", IN_REVIEW: "attention", IN_PROGRESS: "info", WARNING: "attention", INFO: "info",
  REJECTED: "alert", FAILED: "alert", ERROR: "alert", OBSOLETE: "neutral", WITHDRAWN: "neutral", SUPERSEDED: "neutral",
};
export const toneOf = (s) => TONE[s] || "neutral";

/** "IN_REVIEW" -> "In review"; "functional_requirement" -> "Functional requirement". */
export const words = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1).toLowerCase().replace(/_/g, " ") : "");
export const when = (v) => (v ? localStamp(v) : "");

export function listOf(meta, key, fallback) {
  return meta?.vocabulary?.[key] || fallback;
}

export const EMPTY_REQUIREMENT = {
  title: "",
  description: "",
  requirement_type: "functional_requirement",
  category: "",
  priority: "NORMAL",
  criticality: "MEDIUM",
  domain: "",
  discipline: "",
  source: "",
  classification: "",
  owner_user_id: "",
};
export const EMPTY_RULE = { code: "", name: "", rule_type: "REQUIRED", target_attribute: "title", severity: "ERROR", message: "" };

export function toPayload(form) {
  const payload = { ...form };
  if (payload.project_id == null || payload.project_id === "") delete payload.project_id;
  if (!payload.owner_user_id) delete payload.owner_user_id;
  else payload.owner_user_id = Number(payload.owner_user_id);
  return payload;
}
