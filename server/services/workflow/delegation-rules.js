// Rules for creating a workflow delegation, in one place so the synchronous and asynchronous service paths
// cannot drift apart. Everything here is a pure function of values the caller has already resolved on the
// server (the authenticated actor, the request's tenant, the delegate's user row and home tenant); nothing here
// reads the request body for identity or tenant.
//
// A delegation lets another person act in the creator's name, so creation must be tight:
//   * the creator is always the authenticated user (never a value from the body);
//   * the delegate must be an ACTIVE user whose home tenant is the tenant the delegation is created in;
//   * nobody may delegate to themselves;
//   * dates use the one format the active-window query compares (see below) and must be in order.
//
// Date convention. The approvals queries decide whether a delegation is active by comparing the stored text
// with `to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')`. That is only a correct time comparison when
// both sides are fixed-width UTC strings in exactly that shape, so that is the only shape accepted - anything
// else (ISO "T"/"Z", date-only, other widths) is rejected rather than silently rewritten.
import { HttpError } from "../../validation.js";

export const DELEGATION_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

// Reasons used in the denied audit event. They name the rule that failed and nothing about the target user.
export const DELEGATION_DENIAL = Object.freeze({
  INVALID_DELEGATE: "invalid_delegate",
  SELF_DELEGATION: "self_delegation",
  INVALID_DATES: "invalid_dates",
  NO_ACTOR: "no_actor",
});

export class DelegationRejected extends HttpError {
  constructor(status, message, reason, details) {
    super(status, message, details);
    this.denial = reason;
  }
}

/** True for a real calendar moment written exactly as `YYYY-MM-DD HH:MM:SS`. */
export function isValidDelegationTimestamp(value) {
  if (typeof value !== "string") return false;
  const m = DELEGATION_TIMESTAMP.exec(value);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59) return false;
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  // Date.UTC rolls impossible days over (Feb 30 -> Mar 2); a real date round-trips unchanged.
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

const absent = (v) => v === undefined || v === null || v === "";

const badDate = (field, message) => new DelegationRejected(400, message, DELEGATION_DENIAL.INVALID_DATES, { field });

/**
 * Validates and returns the dates to store. A date that is not supplied is not invented except the existing
 * default (`starts_at` = now); a supplied date is stored exactly as given.
 *   starts_at  absent -> `now`;  present -> must be a valid timestamp
 *   ends_at    absent -> null (no end);  present -> valid and not earlier than the effective start
 */
export function validateDelegationDates(body = {}, now) {
  const rawStart = body.starts_at ?? body.startsAt;
  const rawEnd = body.ends_at ?? body.endsAt;
  if (!absent(rawStart) && !isValidDelegationTimestamp(rawStart)) {
    throw badDate("starts_at", "starts_at must be a valid date and time written as YYYY-MM-DD HH:MM:SS (UTC)");
  }
  if (!absent(rawEnd) && !isValidDelegationTimestamp(rawEnd)) {
    throw badDate("ends_at", "ends_at must be a valid date and time written as YYYY-MM-DD HH:MM:SS (UTC)");
  }
  const starts_at = absent(rawStart) ? now : rawStart;
  const ends_at = absent(rawEnd) ? null : rawEnd;
  // Fixed-width UTC text compares chronologically, the same way the active-window query does.
  if (ends_at !== null && ends_at < starts_at) {
    throw badDate("ends_at", "ends_at must not be earlier than starts_at");
  }
  return { starts_at, ends_at };
}

/**
 * Decides whether a delegation may be created and returns the values to persist.
 *
 * @param {object} input
 * @param {{id:number}|null} input.actor            authenticated user (from the session)
 * @param {number|string} input.tenantId            the tenant the delegation is created in (request context)
 * @param {object|null} input.target                the delegate's user row, resolved by the server (or null)
 * @param {number|string|null} input.targetTenantId the delegate's home tenant, resolved by the server
 * @param {object} input.body                       request body (used only for dates and reason)
 * @param {string} input.now                        current UTC time, `YYYY-MM-DD HH:MM:SS`
 */
export function prepareDelegation({ actor, tenantId, target, targetTenantId, body = {}, now }) {
  if (!actor || actor.id == null) {
    throw new DelegationRejected(403, "Authentication required", DELEGATION_DENIAL.NO_ACTOR);
  }
  const tenant = Number(tenantId);
  if (!Number.isFinite(tenant) || tenant <= 0) throw new HttpError(403, "Tenant context required");

  // Not found, inactive and other-tenant are one answer, so the response never says whether a user exists elsewhere.
  const notFound = () => new DelegationRejected(400, "Delegate user not found", DELEGATION_DENIAL.INVALID_DELEGATE);

  // Self-delegation is judged on the resolved identity, so it holds however the id was written.
  if (target && Number(target.id) === Number(actor.id)) {
    throw new DelegationRejected(400, "You cannot delegate to yourself", DELEGATION_DENIAL.SELF_DELEGATION);
  }
  if (!target || target.status !== "active") throw notFound();
  if (targetTenantId == null || Number(targetTenantId) !== tenant) throw notFound();

  const dates = validateDelegationDates(body, now);
  return {
    from_user_id: Number(actor.id), // always the authenticated user; a body value is never read
    to_user_id: Number(target.id),
    tenant_id: tenant,
    starts_at: dates.starts_at,
    ends_at: dates.ends_at,
    reason: typeof body.reason === "string" ? body.reason : "",
  };
}
