import { localStamp } from "../ui/time.ts";
// Words, views and colours for the product data screens.

export const VIEWS = [
  { key: "items", label: "Items" },
  { key: "baselines", label: "Baselines" },
  { key: "rules", label: "Rules" },
  { key: "validation", label: "Validation" },
  { key: "settings", label: "Settings" },
];

export const ITEM_PATH = ["DRAFT", "IN_WORK", "RELEASED", "OBSOLETE"];
export const ITEM_TYPES = ["PART", "PRODUCT", "ASSEMBLY", "DOCUMENT"];

const TONE = {
  RELEASED: "good", ACTIVE: "good", FROZEN: "good", PASS: "good", PASSED: "good", ok: "good",
  DRAFT: "neutral", IN_WORK: "info", IN_REVIEW: "attention", PENDING: "attention", WARNING: "attention", INFO: "info",
  OBSOLETE: "neutral", SUPERSEDED: "neutral", RETIRED: "neutral", ERROR: "alert", FAILED: "alert", FAIL: "alert", error: "alert",
};
export const toneOf = (s) => TONE[s] || "neutral";

/** "IN_WORK" -> "In work". */
export const words = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1).toLowerCase().replace(/_/g, " ") : "");
export const when = (v) => (v ? localStamp(v) : "");
