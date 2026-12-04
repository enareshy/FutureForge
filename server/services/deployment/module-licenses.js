// Per-customer module licensing.
//
// A module is available to a customer (tenant) when BOTH hold:
//   1. the installation entitles it (edition, topology, operator switch: see features.js), and
//   2. the tenant's licence allows it:
//        - a licence row exists, is enabled and today is inside valid_from..valid_to; or
//        - there is no row and the module's manifest says licensing is "included".
//      A module whose manifest says "licensed" is denied without an active row. A row with enabled = 0 switches an
//      included module off for that one customer.
//
// Installation-level entitlement (features.js) is unchanged and still decides first; this only narrows per customer.
import { queryAllAsync, queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { HttpError } from "../../validation.js";
import { loadModules } from "../../modules/index.js";
import { FEATURE_CODES } from "./constants.js";
import { entitlementUnverifiable } from "./errors.js";
import { recordDeploymentChangeAsync } from "./history.js";
import { getTenantAsync } from "../tenants.js";

export const LICENSE_SOURCES = Object.freeze(["contract", "trial", "operator"]);
const CACHE_MS = 30_000;
const cache = new Map(); // tenant id -> { at, rows }

export function invalidateLicenses(tenantId = null) {
  if (tenantId == null) cache.clear();
  else cache.delete(String(tenantId));
}

function licensingOf(code) {
  const module = loadModules().find((m) => m.code === code);
  return module ? module.licensing : "included";
}

/** Pure rule: does this licence row (or its absence) allow the module on `today` (YYYY-MM-DD)? */
export function licenseAllows({ code, row, licensing = licensingOf(code), today = nowIso().slice(0, 10) }) {
  if (!row) return licensing === "included" ? { allowed: true, reason: "included" } : { allowed: false, reason: "no_license" };
  if (!Number(row.enabled)) return { allowed: false, reason: "license_disabled" };
  if (row.valid_from && today < String(row.valid_from).slice(0, 10)) return { allowed: false, reason: "license_not_started" };
  if (row.valid_to && today > String(row.valid_to).slice(0, 10)) return { allowed: false, reason: "license_expired" };
  return { allowed: true, reason: "licensed" };
}

async function tenantRows(db, tenantId) {
  const key = String(tenantId);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows;
  const rows = await queryAllAsync(db, "SELECT * FROM tenant_module_licenses WHERE tenant_id = ?", [Number(tenantId)]);
  const byCode = new Map(rows.map((r) => [r.module_code, r]));
  cache.set(key, { at: Date.now(), rows: byCode });
  return byCode;
}

export async function moduleLicenseDecision(db, tenantId, code) {
  // No tenant (a platform-level caller): there are no licence rows to read, so only the manifest default applies.
  if (tenantId == null || !Number.isFinite(Number(tenantId))) return licenseAllows({ code, row: null });
  const rows = await tenantRows(db, tenantId);
  return licenseAllows({ code, row: rows.get(code) });
}

/** Express gate: run after authentication (which resolves req.tenantId) and the install-level feature gate. */
export function requireModuleLicense(db, code) {
  const gate = async (req, _res, next) => {
    try {
      const decision = await moduleLicenseDecision(db, req.tenantId, code);
      if (decision.allowed) return next();
      return next(
        new HttpError(403, `Module '${code}' is not licensed for this customer`, { feature: code, reason: decision.reason })
      );
    } catch (err) {
      console.error(`[licence] could not resolve '${code}'`, err);
      return next(entitlementUnverifiable(code));
    }
  };
  gate.moduleLicenseGate = code;
  return gate;
}

/** What a tenant may use: installation entitlement AND licence, for every feature code. */
export async function tenantModuleAccess(db, tenantId, capabilities) {
  const rows = await tenantRows(db, tenantId);
  const out = {};
  for (const code of FEATURE_CODES) {
    const installation = capabilities?.features?.[code] === true;
    const decision = licenseAllows({ code, row: rows.get(code) });
    out[code] = { available: installation && decision.allowed, installation, license: decision.reason };
  }
  return out;
}

/** The install's feature map with the customer's module licences applied (a module the customer's licence excludes becomes false). */
export async function tenantFeatures(db, tenantId, capabilities) {
  const features = { ...(capabilities?.features || {}) };
  if (tenantId == null || !Number.isFinite(Number(tenantId))) return features;
  const access = await tenantModuleAccess(db, tenantId, capabilities);
  for (const [code, a] of Object.entries(access)) if (features[code] !== undefined && a.installation && !a.available) features[code] = false;
  return features;
}

function publicLicense(row) {
  return {
    tenant_id: Number(row.tenant_id),
    module_code: row.module_code,
    enabled: Boolean(Number(row.enabled)),
    source: row.source,
    valid_from: row.valid_from || null,
    valid_to: row.valid_to || null,
    notes: row.notes || "",
    updated_at: row.updated_at,
  };
}

export async function listTenantLicensesAsync(db, tenantId) {
  await getTenantAsync(db, Number(tenantId)); // 404 for an unknown tenant
  const rows = await queryAllAsync(db, "SELECT * FROM tenant_module_licenses WHERE tenant_id = ? ORDER BY module_code", [Number(tenantId)]);
  return rows.map(publicLicense);
}

function checkDate(value, field) {
  if (value === null || value === undefined || value === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value)) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new HttpError(400, "Invalid module licence", { field, reason: "date YYYY-MM-DD" });
  }
  return String(value);
}

const rowOf = (db, tenantId, code) =>
  queryOneAsync(db, "SELECT * FROM tenant_module_licenses WHERE tenant_id = ? AND module_code = ?", [Number(tenantId), code]);

export async function setTenantLicenseAsync(db, tenantId, code, body = {}, actor = null, ip = null) {
  await getTenantAsync(db, Number(tenantId));
  if (!FEATURE_CODES.includes(code)) throw new HttpError(404, `Unknown module '${code}'`, { module: code });
  const source = body.source === undefined ? "contract" : String(body.source);
  if (!LICENSE_SOURCES.includes(source)) throw new HttpError(400, "Invalid module licence", { field: "source", reason: LICENSE_SOURCES.join("|") });
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    throw new HttpError(400, "Invalid module licence", { field: "enabled", reason: "boolean" });
  }
  const validFrom = checkDate(body.valid_from, "valid_from");
  const validTo = checkDate(body.valid_to, "valid_to");
  if (validFrom && validTo && validTo < validFrom) {
    throw new HttpError(400, "Invalid module licence", { field: "valid_to", reason: "before valid_from" });
  }
  const enabled = body.enabled === false ? 0 : 1;
  const notes = String(body.notes ?? "");
  const now = nowIso();

  const before = await rowOf(db, tenantId, code);
  if (before) {
    await runAsync(
      db,
      `UPDATE tenant_module_licenses SET enabled = ?, source = ?, valid_from = ?, valid_to = ?, notes = ?, updated_by = ?, updated_at = ?
        WHERE tenant_id = ? AND module_code = ?`,
      [enabled, source, validFrom, validTo, notes, actor?.id ?? null, now, Number(tenantId), code]
    );
  } else {
    await runAsync(
      db,
      `INSERT INTO tenant_module_licenses (tenant_id, module_code, enabled, source, valid_from, valid_to, notes, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [Number(tenantId), code, enabled, source, validFrom, validTo, notes, actor?.id ?? null, now, now]
    );
  }
  invalidateLicenses(tenantId);
  const after = await rowOf(db, tenantId, code);
  await recordDeploymentChangeAsync(db, {
    action: before ? "ModuleLicenseUpdated" : "ModuleLicenseGranted",
    entityType: "module_license",
    entityRef: `${tenantId}:${code}`,
    before: before ? publicLicense(before) : {},
    after: publicLicense(after),
    actor,
    ip,
  });
  return publicLicense(after);
}

export async function removeTenantLicenseAsync(db, tenantId, code, actor = null, ip = null) {
  await getTenantAsync(db, Number(tenantId));
  const before = await rowOf(db, tenantId, code);
  if (!before) throw new HttpError(404, "No licence row for this module", { module: code });
  await runAsync(db, "DELETE FROM tenant_module_licenses WHERE tenant_id = ? AND module_code = ?", [Number(tenantId), code]);
  invalidateLicenses(tenantId);
  await recordDeploymentChangeAsync(db, {
    action: "ModuleLicenseRemoved",
    entityType: "module_license",
    entityRef: `${tenantId}:${code}`,
    before: publicLicense(before),
    after: {},
    actor,
    ip,
  });
  return { removed: true };
}
