// Meta-model registry: what a definition may contain. Pure functions, no database access.
// Only TypeScript syntax Node can strip (annotations, interfaces, `import type`); see server/migrations/runner.ts.

export const STATUS_CATEGORIES = ["in_work", "in_review", "released", "superseded", "obsolete"] as const;
export const KINDS = ["type", "attribute", "value_list", "lifecycle", "relationship_type", "view", "overlay", "numbering", "extension_point", "form"] as const;
/** What a form is for, where its fields may take a value from (the record it is printed for), and how a typed field is shown. */
export const FORM_TARGETS = ["dispatch"] as const;
export const FORM_SOURCES = ["value", "list.number", "list.customer", "list.customer_ref", "list.ship_to", "list.carrier", "list.tracking_ref", "list.planned_date", "list.dispatched_at", "list.notes", "lines.serials", "lines.lots", "lines.count", "lines.quantity"] as const;
export const FORM_FIELD_TYPES = ["text", "longtext", "number", "date", "list"] as const;
export const DATA_TYPES = ["string", "integer", "decimal", "boolean", "date", "datetime", "reference", "multi_value"] as const;
export const KEY_PATTERN = /^[a-z][a-z0-9_.]*$/;

export interface Definition {
  kind: string;
  key: string;
  parent_key?: string | null;
  name: string;
  body: Record<string, any>;
}

/** A definition as the resolver sees it, with the namespace it lives in. */
export interface Resolved extends Definition {
  namespace_key: string;
  namespace_kind: string;
}

/** Finds a definition by kind and key among the candidates visible to one customer (own definitions first). */
export type Resolver = (kind: string, key: string) => Resolved | undefined;

export interface Problem {
  kind: string;
  key: string;
  message: string;
}

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Problems with one definition. `licensed` says whether a module is switched on for the customer: a definition may not
 * build on a module the customer has not licensed.
 */
export function validateDefinition(def: Definition, resolve: Resolver, licensed: (moduleKey: string) => boolean): Problem[] {
  const out: Problem[] = [];
  const bad = (message: string) => out.push({ kind: def.kind, key: def.key, message });
  const body = def.body;

  if (!(KINDS as readonly string[]).includes(def.kind)) return [{ kind: def.kind, key: def.key, message: `unknown kind ${def.kind}` }];
  if (!KEY_PATTERN.test(def.key)) bad("key must be lower case letters, digits, underscore or dot, starting with a letter");
  if (!def.name || !String(def.name).trim()) bad("name is required");
  if (!isObject(body)) return [...out, { kind: def.kind, key: def.key, message: "body must be an object" }];
  if (def.parent_key && def.kind !== "type") bad("only types inherit");

  const need = (kind: string, key: unknown, what: string): Resolved | undefined => {
    const found = typeof key === "string" ? resolve(kind, key) : undefined;
    if (!found) {
      bad(`${what} ${JSON.stringify(key)} is not defined`);
      return undefined;
    }
    if (found.namespace_kind === "module" && !licensed(found.namespace_key)) bad(`${what} ${key} belongs to module ${found.namespace_key}, which is not licensed`);
    return found;
  };

  switch (def.kind) {
    case "type": {
      if (def.parent_key) {
        need("type", def.parent_key, "parent type");
        // Walk up: a cycle through this definition is refused.
        const seen = new Set<string>([def.key]);
        let at: string | null | undefined = def.parent_key;
        while (at) {
          if (seen.has(at)) {
            bad("inheritance cycle");
            break;
          }
          seen.add(at);
          at = resolve("type", at)?.parent_key;
        }
      }
      for (const a of Array.isArray(body.attributes) ? body.attributes : []) need("attribute", a?.key, "attribute");
      if (body.attributes !== undefined && !Array.isArray(body.attributes)) bad("attributes must be a list");
      if (body.lifecycle !== undefined) need("lifecycle", body.lifecycle, "lifecycle");
      if (body.numbering !== undefined) need("numbering", body.numbering, "numbering");
      break;
    }
    case "attribute": {
      if (!(DATA_TYPES as readonly string[]).includes(body.data_type)) bad(`data_type must be one of ${DATA_TYPES.join(", ")}`);
      if (body.value_list !== undefined) need("value_list", body.value_list, "value list");
      break;
    }
    case "value_list": {
      const values = Array.isArray(body.values) ? body.values : [];
      if (!values.length) bad("a value list needs at least one value");
      const keys = new Set<string>();
      for (const v of values) {
        if (!v || typeof v.key !== "string" || !v.key) bad("every value needs a key");
        else if (keys.has(v.key)) bad(`duplicate value key ${v.key}`);
        else keys.add(v.key);
      }
      break;
    }
    case "lifecycle": {
      const states = Array.isArray(body.states) ? body.states : [];
      if (!states.length) bad("a lifecycle needs at least one state");
      const keys = new Set<string>();
      for (const s of states) {
        if (!s || typeof s.key !== "string" || !s.key || typeof s.name !== "string" || !s.name) bad("every state needs a key and a name");
        else if (keys.has(s.key)) bad(`duplicate state key ${s.key}`);
        else keys.add(s.key);
        if (s && !(STATUS_CATEGORIES as readonly string[]).includes(s.category)) bad(`state ${s?.key} needs a status category: ${STATUS_CATEGORIES.join(", ")}`);
      }
      if (!keys.has(body.initial)) bad("initial must be one of the states");
      for (const t of Array.isArray(body.transitions) ? body.transitions : []) {
        if (!keys.has(t?.from) || !keys.has(t?.to)) bad(`transition ${t?.from} -> ${t?.to} names an unknown state`);
      }
      break;
    }
    case "relationship_type": {
      need("type", body.source_type, "source type");
      need("type", body.target_type, "target type");
      break;
    }
    case "view": {
      need("type", body.type, "type");
      if (!Array.isArray(body.columns) || !body.columns.length) bad("a view needs columns");
      break;
    }
    case "overlay": {
      need("type", body.target_type, "target type");
      for (const k of Array.isArray(body.add_attributes) ? body.add_attributes : []) need("attribute", k, "attribute");
      if (body.hide !== undefined && !Array.isArray(body.hide)) bad("hide must be a list of attribute keys");
      if (body.rename !== undefined && !isObject(body.rename)) bad("rename must map attribute keys to labels");
      if (body.type_label !== undefined && (typeof body.type_label !== "string" || !body.type_label.trim())) bad("type_label must be a non-empty text: what this customer calls the target type");
      break;
    }
    case "numbering": {
      if (typeof body.pattern !== "string" || !/\{seq:\d+\}/.test(body.pattern)) bad("pattern needs a {seq:N} counter, for example P-{seq:6}");
      break;
    }
    case "form": {
      if (!(FORM_TARGETS as readonly string[]).includes(body.target)) bad(`target must be one of ${FORM_TARGETS.join(", ")}`);
      if (body.customers !== undefined && (!Array.isArray(body.customers) || body.customers.some((c: unknown) => typeof c !== "string" || !c.trim()))) bad("customers must be a list of customer names");
      const sections = Array.isArray(body.sections) ? body.sections : [];
      if (!sections.length) bad("a form needs at least one section");
      const fieldKeys = new Set<string>();
      for (const sec of sections) {
        if (!isObject(sec) || typeof sec.title !== "string" || !sec.title.trim()) { bad("every section needs a title"); continue; }
        const fields = Array.isArray(sec.fields) ? sec.fields : [];
        if (!fields.length) bad(`section ${sec.title} needs at least one field`);
        for (const f of fields) {
          if (!isObject(f) || typeof f.key !== "string" || !KEY_PATTERN.test(f.key) || typeof f.label !== "string" || !f.label.trim()) { bad(`every field of ${sec.title} needs a key (lower case) and a label`); continue; }
          if (fieldKeys.has(f.key)) bad(`duplicate field key ${f.key}`);
          fieldKeys.add(f.key);
          if (f.source !== undefined && !(FORM_SOURCES as readonly string[]).includes(f.source)) bad(`field ${f.key}: source must be one of ${FORM_SOURCES.join(", ")}`);
          if (f.type !== undefined && !(FORM_FIELD_TYPES as readonly string[]).includes(f.type)) bad(`field ${f.key}: type must be one of ${FORM_FIELD_TYPES.join(", ")}`);
        }
      }
      break;
    }
    case "extension_point": {
      bad("extension points are defined by the core, not by a customer");
      break;
    }
  }
  return out;
}
