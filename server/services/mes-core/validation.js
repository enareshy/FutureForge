// Small input helpers for MES core. Each takes a loose request value and returns a clean one or throws a 422 through `fail`.
import { HttpError } from "../../validation.js";

export function text(value, { max = 300, label = "value", required = false, fail = defaultFail } = {}) {
  const out = value === undefined || value === null ? "" : String(value).trim();
  if (required && !out) throw fail(`${label} is required`);
  if (out.length > max) throw fail(`${label} must be at most ${max} characters`);
  return out;
}

const CODE = /^[A-Z0-9][A-Z0-9_.-]{0,59}$/;
export function code(value, { label = "code", fail = defaultFail } = {}) {
  const out = String(value ?? "").trim().toUpperCase();
  if (!CODE.test(out)) throw fail(`${label} must be 1 to 60 characters: letters, digits, dot, dash, underscore`);
  return out;
}

export function oneOf(value, allowed, { label = "value", fail = defaultFail } = {}) {
  const out = String(value ?? "").trim().toUpperCase();
  if (!allowed.includes(out)) throw fail(`${label} must be one of ${allowed.join(", ")}`);
  return out;
}

export function wholeNumber(value, { label = "value", min = 0, max = 1_000_000, fail = defaultFail } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw fail(`${label} must be a whole number from ${min} to ${max}`);
  return n;
}

export function nonNegative(value, { label = "value", fail = defaultFail } = {}) {
  if (value === null || value === "" || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw fail(`${label} must be a number of zero or more`);
  return n;
}

// A calendar date as YYYY-MM-DD (or empty).
export function dateText(value, { label = "date", fail = defaultFail } = {}) {
  const out = String(value ?? "").trim();
  if (!out) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(out);
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!d || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
    throw fail(`${label} must be a date as YYYY-MM-DD`);
  }
  return out;
}

export function timeZone(value, { label = "time_zone", fail = defaultFail } = {}) {
  const out = String(value ?? "").trim();
  if (!out) return "";
  try {
    new Intl.DateTimeFormat("en", { timeZone: out });
  } catch {
    throw fail(`${label} is not a known time zone`);
  }
  return out;
}

export function stringList(value, { label = "list", max = 50, itemMax = 80, fail = defaultFail } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw fail(`${label} must be a list`);
  if (value.length > max) throw fail(`${label} may hold at most ${max} entries`);
  const out = [];
  for (const item of value) {
    const s = text(item, { max: itemMax, label: `${label} entry`, required: true, fail });
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export function jsonObject(value, { label = "metadata", fail = defaultFail } = {}) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw fail(`${label} must be an object`);
  if (JSON.stringify(value).length > 20_000) throw fail(`${label} is too large`);
  return value;
}

export function parseJson(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function pageOf(query = {}, { defaultSize = 50, maxSize = 500 } = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const size = Math.min(maxSize, Math.max(1, parseInt(query.pageSize ?? query.page_size, 10) || defaultSize));
  return { page, limit: size, offset: (page - 1) * size };
}

const defaultFail = (message) => new HttpError(422, message);

// A unique-constraint violation from Postgres.
export const isUniqueViolation = (error) => error?.code === "23505" || /duplicate key|unique constraint/i.test(String(error?.message || ""));

/**
 * The place of a factory node or a resource in the floor plan, kept in its metadata as `layout`: { x, y, w, d, h? } in metres from the corner of the
 * parent (x, y), its footprint (w wide, d deep) and optionally its height. Returns the metadata unchanged when there is no layout; refuses a
 * malformed one, so the 3D view never has to guess.
 */
export function withValidLayout(metadata, { fail = defaultFail } = {}) {
  const layout = metadata?.layout;
  if (layout === undefined || layout === null) return metadata;
  if (typeof layout !== "object" || Array.isArray(layout)) throw fail("layout must be { x, y, w, d }");
  const unknown = Object.keys(layout).filter((k) => !["x", "y", "w", "d", "h", "r", "model", "zone"].includes(k));
  if (unknown.length) throw fail(`layout has unknown fields: ${unknown.join(", ")}`);
  const out = {};
  for (const key of ["x", "y", "w", "d"]) {
    const n = layout[key];
    if (typeof n !== "number" || !Number.isFinite(n)) throw fail(`layout.${key} must be a number`);
    if ((key === "x" || key === "y") && (n < 0 || n > 100000)) throw fail(`layout.${key} must be from 0 to 100000`);
    if ((key === "w" || key === "d") && (n <= 0 || n > 100000)) throw fail(`layout.${key} must be above 0 and at most 100000`);
    out[key] = n;
  }
  if (layout.h !== undefined) {
    if (typeof layout.h !== "number" || !(layout.h > 0 && layout.h <= 1000)) throw fail("layout.h must be above 0 and at most 1000");
    out.h = layout.h;
  }
  // D8: how the plant world draws it: a quarter turn (0, 90, 180, 270) and the key of the model in the kit (lathe, mill, rack ...)
  if (layout.r !== undefined) {
    if (![0, 90, 180, 270].includes(layout.r)) throw fail("layout.r must be 0, 90, 180 or 270");
    out.r = layout.r;
  }
  if (layout.model !== undefined) {
    if (typeof layout.model !== "string" || !/^[a-z][a-z0-9_]{0,39}$/.test(layout.model)) throw fail("layout.model must be a model key such as lathe");
    out.model = layout.model;
  }
  // D9: what a place is for in the living factory: where goods arrive, where people take a break, where stock is kept
  if (layout.zone !== undefined) {
    if (!["goods_in", "break", "storage"].includes(layout.zone)) throw fail("layout.zone must be goods_in, break or storage");
    out.zone = layout.zone;
  }
  return { ...metadata, layout: out };
}
