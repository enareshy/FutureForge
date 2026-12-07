// Pure helpers for the Plans page: labels, what a plan in each state allows, and the bodies of what people type. The server holds every rule (a released plan
// is frozen, every operation needs an active work centre, a skill only of an operator); this checks the obvious mistakes first.

export const STATUS_LABEL = { DRAFT: "Draft", RELEASED: "Released", SUPERSEDED: "Superseded", OBSOLETE: "Obsolete" };
export const RESOURCE_TYPES = ["OPERATOR", "MACHINE", "ROBOT", "TOOL", "FIXTURE", "GAUGE"];

/** What can be done to a plan revision in this state. */
export function planActions(status) {
  return {
    edit: status === "DRAFT",
    release: status === "DRAFT",
    delete: status === "DRAFT",
    revise: status === "RELEASED" || status === "SUPERSEDED",
    obsolete: status === "RELEASED" || status === "SUPERSEDED",
  };
}

const num = (v) => (v === "" || v === null || v === undefined ? NaN : Number(v));

export function buildPlanBody(form) {
  const errors = [];
  if (!String(form.code || "").trim()) errors.push("Give the plan a code.");
  if (!String(form.name || "").trim()) errors.push("Give the plan a name.");
  const mbom = String(form.mbom_revision_id || "").trim();
  if (mbom && !(Number(mbom) >= 1)) errors.push("The MBOM revision is its number (id).");
  if (errors.length) return { errors };
  const body = { code: form.code.trim(), name: form.name.trim(), description: String(form.description || "").trim() };
  if (String(form.item || "").trim()) body.item = form.item.trim();
  if (mbom) body.mbom_revision_id = Number(mbom);
  return { body };
}

export function buildOperationBody(form) {
  const errors = [];
  if (!String(form.name || "").trim()) errors.push("Give the operation a name.");
  if (!form.node_id) errors.push("Choose the work centre where it is done.");
  const setup = form.setup_minutes === "" || form.setup_minutes === undefined ? 0 : num(form.setup_minutes);
  const run = form.run_minutes_per_unit === "" || form.run_minutes_per_unit === undefined ? 0 : num(form.run_minutes_per_unit);
  if (!(setup >= 0)) errors.push("Setup minutes is a number from 0.");
  if (!(run >= 0)) errors.push("Run minutes per unit is a number from 0.");
  if (errors.length) return { errors };
  return {
    body: {
      name: form.name.trim(),
      node_id: Number(form.node_id),
      setup_minutes: setup,
      run_minutes_per_unit: run,
      instructions: String(form.instructions || "").trim(),
      inspection_required: form.inspection_required === true,
      produces_item: form.produces_item === true,
      ...(String(form.setup_group || "").trim() ? { setup_group: String(form.setup_group).trim() } : {}),
    },
  };
}

/** What an operation needs: a type (and for an operator a skill, for several a quantity), or one named resource. */
export function buildNeedBody(form) {
  const errors = [];
  const named = String(form.resource || "").trim();
  const quantity = form.quantity === "" || form.quantity === undefined ? 1 : num(form.quantity);
  if (!Number.isInteger(quantity) || quantity < 1) errors.push("Quantity is a whole number from 1.");
  if (named && quantity !== 1) errors.push("A named resource is needed once; ask for a type to need several.");
  if (String(form.skill || "").trim() && form.resource_type !== "OPERATOR") errors.push("A skill can only be asked of an operator.");
  if (errors.length) return { errors };
  const body = named ? { resource_id: named } : { resource_type: form.resource_type || "OPERATOR", quantity };
  if (String(form.skill || "").trim()) body.skill = form.skill.trim();
  return { body };
}

export function buildCharacteristicBody(form) {
  const errors = [];
  if (!String(form.ref || "").trim()) errors.push("Give the dimension a reference, like DIA-62.");
  const [min, max] = [num(form.min), num(form.max)];
  if (!Number.isFinite(min) || !Number.isFinite(max)) errors.push("Give the lower and upper limits.");
  else if (min > max) errors.push("The lower limit must not be above the upper limit.");
  const nominal = form.nominal === "" || form.nominal === undefined ? undefined : num(form.nominal);
  if (nominal !== undefined && !Number.isFinite(nominal)) errors.push("The nominal value is a number.");
  if (errors.length) return { errors };
  return { body: { ref: form.ref.trim(), description: String(form.description || "").trim(), min, max, ...(nominal !== undefined ? { nominal } : {}), uom: String(form.uom || "").trim(), mandatory: form.mandatory !== false } };
}

export function buildStepBody(form) {
  if (!String(form.text || "").trim()) return { errors: ["Write what the operator has to do."] };
  return { body: { text: form.text.trim(), safety: form.safety === true, mandatory: form.mandatory !== false, ...(String(form.document || "").trim() ? { document: form.document.trim() } : {}) } };
}

/** The factory's nodes as options, indented by depth, work centres (lines and cells) first in meaning but all listed. */
export function nodeOptions(tree) {
  const out = [];
  const walk = (nodes, depth) => {
    for (const n of nodes || []) {
      out.push({ id: n.id, label: `${"  ".repeat(depth)}${n.code} ${n.name || ""}`.trimEnd(), type: n.node_type, workCentre: ["LINE", "CELL"].includes(n.node_type) });
      walk(n.children, depth + 1);
    }
  };
  walk(tree, 0);
  return out;
}

export function listQuery({ status = "", q = "", latest = true } = {}) {
  const p = new URLSearchParams();
  if (status) p.set("status", status);
  if (q.trim()) p.set("q", q.trim());
  if (latest) p.set("latest_only", "true");
  const t = p.toString();
  return t ? `?${t}` : "";
}

/** A line for what an operation needs. */
export function needText(n) {
  const who = n.resource_code ? n.resource_code : `${n.quantity} × ${n.resource_type.toLowerCase()}`;
  return n.skill ? `${who} (skill: ${n.skill})` : who;
}
