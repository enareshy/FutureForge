// Module manifest: the one place a module says what it contributes to the platform.
//
// A manifest is plain data. It does not register anything by itself; the existing registries (access object types,
// search types, event types, numbering, deployment features) stay the source of truth for behaviour. The manifest
// names what the module owns so that a module can be listed, licensed, scaffolded and checked as one unit, and a
// test fails when a manifest and the registries disagree.
//
// `code` is the deployment feature code, so the manifest, the entitlement catalog and (later) per-customer module
// licensing all use one identifier.

const LIST_FIELDS = [
  "dependsOn", // other module codes that must be present
  "permissionResources", // IAM resources the module governs (iam.<module>.<area>)
  "navigation", // web menu entries: { to, label }
  "searchTypes", // search object type codes
  "eventTypes", // domain event codes the module publishes
  "numberingTypes", // numbering object types the module allocates
  "workflowHooks", // workflow template / binding codes the module uses
  "accessObjectTypes", // record types protected by the access layer
  "aiSyncTypes", // event codes forwarded to the AI platform
  "recordTables", // tables of customer data the module owns (each has a tenant_id), counted for usage metering
];

const CODE = /^[a-z][a-z0-9_]*$/;

// "included": available to every customer unless a licence row switches it off.
// "licensed": available only to customers with an active licence row.
export const LICENSING_MODES = ["included", "licensed"];

export function defineModule(manifest) {
  const errors = [];
  const m = manifest || {};
  if (!CODE.test(String(m.code || ""))) errors.push("code must be lower_snake_case");
  if (!m.name || typeof m.name !== "string") errors.push("name is required");
  if (!m.resourcePrefix || !/^iam\.[a-z][a-z0-9-]*$/.test(m.resourcePrefix)) {
    errors.push("resourcePrefix must look like iam.<module>");
  }
  const licensing = m.licensing === undefined ? "included" : m.licensing;
  if (!LICENSING_MODES.includes(licensing)) errors.push(`licensing must be one of ${LICENSING_MODES.join(", ")}`);
  const out = { code: m.code, name: m.name, description: m.description || "", resourcePrefix: m.resourcePrefix, licensing };
  for (const field of LIST_FIELDS) {
    const value = m[field] === undefined ? [] : m[field];
    if (!Array.isArray(value)) {
      errors.push(`${field} must be a list`);
      out[field] = [];
      continue;
    }
    out[field] = value;
    if (field === "recordTables") {
      value.forEach((t) => {
        if (typeof t !== "string" || !/^[a-z][a-z0-9_]*$/.test(t)) errors.push(`recordTables entry ${JSON.stringify(t)} must be a table name`);
      });
    }
    if (field === "navigation") {
      value.forEach((entry, i) => {
        if (!entry || !entry.to || !entry.label) errors.push(`navigation[${i}] needs to and label`);
      });
    } else if (value.some((v) => typeof v !== "string" || !v)) {
      errors.push(`${field} must be a list of non-empty strings`);
    }
    if (field !== "navigation" && new Set(value).size !== value.length) errors.push(`${field} has duplicates`);
  }
  for (const resource of out.permissionResources) {
    if (out.resourcePrefix && resource !== out.resourcePrefix && !resource.startsWith(`${out.resourcePrefix}.`)) {
      errors.push(`permission resource ${resource} is outside ${out.resourcePrefix}`);
    }
  }
  if (errors.length) throw new Error(`Invalid module manifest ${m.code || "(no code)"}: ${errors.join("; ")}`);
  return Object.freeze(out);
}
