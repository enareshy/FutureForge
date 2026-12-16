// Offline capture (docs/MES_EXECUTION_PROPOSAL.md, AR-10): shop floors lose their network. The terminal keeps what the operator does on the device and
// sends it in order when it is back: Start, Pause, Resume, record material, record a measurement, do a step or mark it not done, End. Each action carries the time on the device when
// it happened and the batch carries the device's clock when it was sent; the server works out how far the device clock is from its own and corrects
// every time by that difference (so a device that is ten minutes slow still gets the right times, as long as the clock ran at the right speed).
//
//   - The batch is for one operator, the signed-in user (a shared terminal must not replay one person's work under another's name).
//   - Every action has the terminal's own `client_id`; one the server has seen before is reported as a duplicate and not applied again, so sending a
//     batch twice after a dropped connection is harmless. A later action may name an execution started in the same batch as `client:<client_id>`.
//   - Actions are applied in order with the same rules as live ones (assignment, readiness, quantities, buyoff, serials); one that is refused is
//     reported with the reason and the actions that depend on it are refused too. Times that are still in the future after correction, or more than a
//     week old, are refused. Within an execution the times never go backwards.
//   - An execution started this way is marked time_source DEVICE.
import { queryOneAsync, runAsync } from "../../db-async.js";
import { nowIso } from "../../db.js";
import { HttpError } from "../../validation.js";
import { writeAuditAsync } from "../audit.js";
import { OBJECT_TYPES } from "./constants.js";
import { invalidExecution } from "./errors.js";
import { endExecution, startExecution } from "./execution.js";
import { consume } from "./genealogy.js";
import { pause, resume } from "./pauses.js";
import { completeStep, markStepNotDone } from "./steps.js";
import { recordMeasurement } from "./quality.js";
import { fromStore, parseInstant, toStore } from "./time.js";
import * as v from "./validation.js";

const bad = (message, details) => invalidExecution(message, details);
const isUniqueViolation = v.isUniqueViolation;
const TYPES = ["START", "PAUSE", "RESUME", "CONSUME", "MEASURE", "STEP", "STEP_NOT_DONE", "END"];
const MAX_ACTIONS = 200;
const MAX_AGE_MS = 7 * 86_400_000;
const FUTURE_MS = 60_000;
const CLIENT_ID = /^[A-Za-z0-9_.:-]{1,100}$/;

async function executionOf(db, tenant, userId, ref) {
  if (typeof ref === "string" && ref.startsWith("client:")) {
    const row = await queryOneAsync(db, "SELECT execution_id, status FROM mes_terminal_actions WHERE tenant_id = ? AND user_id = ? AND client_id = ? AND type = 'START'", [tenant, userId, ref.slice(7)]);
    if (!row || row.status !== "APPLIED" || row.execution_id == null) throw new Error(`it depends on the start ${ref}, which was not applied`);
    return Number(row.execution_id);
  }
  const id = Number(ref);
  if (!Number.isInteger(id) || id < 1) throw new Error("execution is required (an id, or client:<client_id> of a start in this batch)");
  return id;
}

const CLAIM_WAIT_MS = 15_000;
const STALE_MS = 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Take hold of an action before applying it: the row is the claim. If the terminal's id is already there, another request (a retry that overlaps this
 * one) has it, so wait for it to finish and report what it did instead of applying the action a second time.
 */
async function claim(db, tenant, userId, a) {
  try {
    await runAsync(db, "INSERT INTO mes_terminal_actions (tenant_id, user_id, client_id, type, status, device_time, corrected_time, received_at) VALUES (?, ?, ?, ?, 'APPLYING', ?, ?, ?)", [tenant, userId, a.client_id, a.type, toStore(a.deviceTime), toStore(a.corrected), nowIso()]);
    return null;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  const started = Date.now();
  for (;;) {
    const row = await queryOneAsync(db, "SELECT status, execution_id, reason, received_at FROM mes_terminal_actions WHERE tenant_id = ? AND user_id = ? AND client_id = ?", [tenant, userId, a.client_id]);
    if (row && row.status !== "APPLYING") return row;
    if (row && Date.now() - fromStore(row.received_at).getTime() > STALE_MS) return { status: "REJECTED", execution_id: null, reason: "an earlier attempt was interrupted; check the work order before sending it again" };
    if (Date.now() - started > CLAIM_WAIT_MS) return { status: "APPLYING", execution_id: null, reason: "another request is still applying it" };
    await sleep(100);
  }
}

async function finish(db, tenant, userId, a, { status, executionId = null, corrected, reason = "" }) {
  await runAsync(db, "UPDATE mes_terminal_actions SET status = ?, execution_id = ?, corrected_time = ?, reason = ? WHERE tenant_id = ? AND user_id = ? AND client_id = ?", [status, executionId, toStore(corrected), reason.slice(0, 300), tenant, userId, a.client_id]);
}

export async function applyBatch(db, tenantId, body = {}, actor = null, ip = null) {
  const tenant = Number(tenantId);
  if (!actor?.id) throw bad("An operator must be signed in");
  if (Number(body.operator_user_id) !== Number(actor.id)) throw new HttpError(403, "These actions were recorded for another operator; sign in as them to send them");
  let sentAt;
  try {
    sentAt = parseInstant(body.sent_at, "sent_at");
  } catch (error) {
    throw bad(error.message);
  }
  if (!Array.isArray(body.actions) || !body.actions.length) throw bad("actions must be a list with at least one action");
  if (body.actions.length > MAX_ACTIONS) throw bad(`At most ${MAX_ACTIONS} actions in one batch`, { received: body.actions.length });
  const nowMs = Date.now();
  const offset = nowMs - sentAt.getTime(); // how far the device clock is behind the server's (negative: ahead)
  if (Math.abs(offset) > MAX_AGE_MS) throw bad("The terminal clock is more than a week away from the server's; set it right and send again", { offset_seconds: Math.round(offset / 1000) });

  const lastTime = new Map();
  const results = [];
  for (const raw of body.actions) {
    const out = { client_id: raw?.client_id ?? null, type: raw?.type ?? null, status: "applied" };
    results.push(out);
    const a = { ...raw };
    let claimed = false;
    try {
      if (!CLIENT_ID.test(String(a.client_id ?? ""))) throw new Error("client_id is required (letters, digits, dot, dash, underscore, colon)");
      if (!TYPES.includes(a.type)) throw new Error(`type must be one of ${TYPES.join(", ")}`);
      try {
        a.deviceTime = parseInstant(a.device_time, "device_time");
      } catch (error) {
        throw new Error(error.message);
      }
      // Seen before (an earlier send, or one that overlaps this)? Then it is a duplicate and is not applied again.
      const corrected0 = new Date(a.deviceTime.getTime() + offset);
      a.corrected = corrected0;
      const seen = await claim(db, tenant, actor.id, a);
      if (seen) {
        out.status = "duplicate";
        out.was = seen.status.toLowerCase();
        out.execution_id = seen.execution_id == null ? null : Number(seen.execution_id);
        if (seen.reason) out.reason = seen.reason;
        continue;
      }
      claimed = true;
      let corrected = new Date(a.deviceTime.getTime() + offset);
      a.corrected = corrected;
      if (corrected.getTime() > nowMs + FUTURE_MS) throw new Error("the time is in the future even after correcting for the terminal clock");
      if (nowMs - corrected.getTime() > MAX_AGE_MS) throw new Error("the action is more than a week old");
      const payload = a.payload && typeof a.payload === "object" ? a.payload : {};
      let executionId = null;
      let result;
      if (a.type === "START") {
        // A past start must not overlap what the operator has already done.
        const clash = await queryOneAsync(db, "SELECT id FROM mes_operation_executions WHERE tenant_id = ? AND operator_user_id = ? AND ended_at IS NOT NULL AND ended_at > ? LIMIT 1", [tenant, actor.id, toStore(corrected)]);
        if (clash) throw new Error("it would start before another execution of yours ended");
        result = await startExecution(db, tenant, payload.work_order, payload.operation, payload, actor, ip, { startedAt: corrected, timeSource: "DEVICE", entryReason: "Recorded on the terminal while offline" });
        executionId = Number(result.execution.id);
        out.execution_id = executionId;
      } else {
        executionId = await executionOf(db, tenant, actor.id, payload.execution);
        const floor = lastTime.get(executionId);
        if (floor && corrected < floor) {
          corrected = floor; // within an execution the times never go backwards
          out.adjusted = true;
        }
        const internal = { at: corrected };
        if (a.type === "PAUSE") await pause(db, tenant, executionId, payload, actor, ip, internal);
        else if (a.type === "RESUME") await resume(db, tenant, executionId, actor, ip, internal);
        else if (a.type === "CONSUME") await consume(db, tenant, executionId, payload, actor, ip, internal);
        else if (a.type === "MEASURE") await recordMeasurement(db, tenant, executionId, payload, actor, ip, internal);
        else if (a.type === "STEP") await completeStep(db, tenant, executionId, payload.step, payload, actor, ip, internal);
        else if (a.type === "STEP_NOT_DONE") await markStepNotDone(db, tenant, executionId, payload.step, payload, actor, ip, internal);
        else {
          result = await endExecution(db, tenant, executionId, payload, actor, ip, { endedAt: corrected });
          out.accepted = result.execution.qty_accepted;
          out.rejected = result.execution.qty_rejected;
          out.serials = (result.serials || []).map((s) => s.serial_number);
          out.lots = (result.lots || []).map((l) => l.lot_number);
          out.operation_status = result.operation_status;
          out.work_order_status = result.work_order_status;
          out.non_conformance_suggested = result.non_conformance_suggested;
        }
        out.execution_id = executionId;
      }
      lastTime.set(executionId, corrected);
      out.corrected_at = corrected.toISOString();
      await finish(db, tenant, actor.id, a, { status: "APPLIED", executionId, corrected });
    } catch (error) {
      out.status = "rejected";
      out.reason = error.message;
      if (error.code) out.code = error.code;
      if (claimed) await finish(db, tenant, actor.id, a, { status: "REJECTED", corrected: a.corrected || a.deviceTime, reason: error.message });
    }
  }
  const count = (s) => results.filter((r) => r.status === s).length;
  const summary = { applied: count("applied"), duplicate: count("duplicate"), rejected: count("rejected") };
  await writeAuditAsync(db, { actor, action: "mes.terminal.batch", resourceType: OBJECT_TYPES.execution, resourceId: 0, ip, details: { ...summary, offset_seconds: Math.round(offset / 1000) } });
  return { ...summary, offset_seconds: Math.round(offset / 1000), results };
}
