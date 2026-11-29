// Guards the per-workflow self-approval switch (`allow_self_approval` in the start node's configuration).
//
// Turning it on lets the person who starts a workflow also approve it, so it is a governance decision:
//   * only the JSON boolean `true` enables it; any other value is rejected as invalid (D-F: absent = disabled);
//   * enabling it needs `iam.workflow.config:update`, on top of the designer permission (D-B);
//   * switching it off, or omitting it, is the safe direction and needs nothing extra.
// Published versions are immutable and instances are pinned to a version, so a change here never alters a
// running instance.
import { HttpError } from "../../validation.js";

export const SELF_APPROVAL_KEY = "allow_self_approval";
export const SELF_APPROVAL_PERMISSION = { resource: "iam.workflow.config", action: "update" };

const hasOwn = (o, k) => !!o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);

function collectNodes(body) {
  const lists = [body?.graph?.nodes, body?.nodes, body?.snapshot?.nodes, body?.version?.graph?.nodes];
  return lists.filter(Array.isArray).flat();
}

/**
 * Looks through a request body for the switch. Pure.
 * @returns {{values: unknown[], problems: string[]}} every value found, and what is wrong with the request shape.
 */
export function scanSelfApprovalRequest(body, { nodeEndpoint = false, targetNodeType = null } = {}) {
  const values = [];
  const problems = [];
  const inspect = (config, type) => {
    if (!hasOwn(config, SELF_APPROVAL_KEY)) return;
    const value = config[SELF_APPROVAL_KEY];
    values.push(value);
    if (typeof value !== "boolean") problems.push("allow_self_approval must be true or false");
    if (type && type !== "start") problems.push("allow_self_approval is only valid on the start node");
  };
  for (const node of collectNodes(body)) inspect(node?.config, node?.type);
  if (nodeEndpoint) inspect(body?.config, body?.type || targetNodeType);
  return { values, problems: [...new Set(problems)] };
}

/** Decides what a request may do. `canConfigure` is whether the actor holds iam.workflow.config:update. */
export function assessSelfApprovalRequest(scan, canConfigure) {
  if (scan.problems.length) return { ok: false, status: 400, code: "WORKFLOW_SELF_APPROVAL_INVALID", message: scan.problems[0] };
  const enabling = scan.values.some((v) => v === true);
  if (enabling && !canConfigure) {
    return {
      ok: false,
      status: 403,
      code: "WORKFLOW_SELF_APPROVAL_CONFIG_FORBIDDEN",
      message: "Enabling self-approval needs permission to update workflow configuration",
    };
  }
  return { ok: true, enabling };
}

export function toHttpError(assessment) {
  return new HttpError(assessment.status, assessment.message, { code: assessment.code });
}
