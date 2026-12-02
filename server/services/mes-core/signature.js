// Signing an execution (docs/MES_EXECUTION_PROPOSAL.md, step E5b). A signature is the signed-in user re-entering their own password: no proxy
// signing, no drawn signature, no biometrics. A wrong password counts against the account like a failed sign-in (5 in a row lock it for
// 15 minutes), so the signing step cannot be used to guess a password.
import { queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { verifyPassword } from "../../crypto.js";
import { qualityConflict, invalidQuality } from "./errors.js";
import { HttpError } from "../../validation.js";

const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

/** Throws unless `password` is the signed-in user's own. */
export async function verifyOwnPassword(db, actor, password) {
  if (!actor?.id) throw invalidQuality("A user must be signed in to sign");
  if (typeof password !== "string" || !password) throw invalidQuality("password is required: re-enter your own password to sign");
  const user = await queryOneAsync(db, "SELECT id, status, password_hash, password_salt, failed_login_attempts, locked_until FROM users WHERE id = ?", [actor.id]);
  if (!user) throw new HttpError(403, "Signing is not allowed");
  if (user.status !== "active") throw new HttpError(403, "Signing is not allowed: the account is not active");
  if (!verifyPassword(password, user.password_hash, user.password_salt)) {
    const attempts = Number(user.failed_login_attempts) + 1;
    const lock = attempts >= MAX_FAILURES;
    const until = lock ? new Date(Date.now() + LOCK_MINUTES * 60 * 1000).toISOString().replace("T", " ").slice(0, 19) : null;
    await runAsync(db, "UPDATE users SET failed_login_attempts = ?, status = ?, locked_until = ? WHERE id = ?", [attempts, lock ? "locked" : "active", until, user.id]);
    throw new HttpError(403, lock ? "Password does not match; the account is locked for a while" : "Password does not match", { code: "MES_SIGNATURE_REFUSED" });
  }
  if (Number(user.failed_login_attempts) > 0) await runAsync(db, "UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = ?", [user.id]);
}

/** Store a signature. A signature invalidated by an amendment is replaced; a valid one cannot be repeated. */
export async function recordSignature(db, tenantId, execution, kind, actor, note = "", at = nowIso()) {
  const existing = await queryOneAsync(db, "SELECT * FROM mes_signatures WHERE execution_id = ? AND kind = ?", [execution.id, kind]);
  if (existing && existing.valid === true) throw qualityConflict(`This execution already has a valid ${kind.toLowerCase()} signature`, { kind });
  if (existing) {
    await runAsync(db, "UPDATE mes_signatures SET signed_by = ?, note = ?, valid = true, signed_at = ? WHERE id = ?", [actor.id, note, at, existing.id]);
    return Number(existing.id);
  }
  const result = await runAsync(db, "INSERT INTO mes_signatures (tenant_id, organization_id, execution_id, kind, signed_by, note, signed_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [Number(tenantId), execution.organization_id, execution.id, kind, actor.id, note, at]);
  return Number(result.lastInsertId);
}
