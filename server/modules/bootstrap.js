// Creates the IAM resources and permissions a module's manifest declares, so a new module does not have to edit the
// seed. Idempotent: existing resources are left as they are (names, parents and grants are never changed here).
import { queryOne } from "../db.js";
import * as catalog from "../services/catalog.js";
import { ACTIONS } from "../validation.js";
import { loadModules } from "./index.js";

const titleOf = (code) =>
  code
    .split(".")
    .slice(2)
    .join(" ")
    .replace(/[-_]/g, " ")
    .replace(/^./, (c) => c.toUpperCase());

export function ensureModuleResources(db, modules = loadModules()) {
  const app = queryOne(db, "SELECT * FROM applications WHERE code = 'iam'");
  if (!app) return { created: [] };
  const created = [];
  for (const module of modules) {
    const root = module.resourcePrefix;
    const codes = [root, ...module.permissionResources.filter((c) => c !== root)];
    for (const code of codes) {
      if (queryOne(db, "SELECT id FROM resources WHERE code = ?", [code])) continue;
      const parent = code === root ? null : queryOne(db, "SELECT id FROM resources WHERE code = ?", [root]);
      const resource = catalog.createResource(db, {
        application_id: app.id,
        code,
        name: code === root ? `${module.name} service` : `${module.name}: ${titleOf(code) || code}`,
        kind: code === root ? "module" : "object",
        parent_id: parent?.id || null,
        description: "",
      });
      for (const action of ACTIONS) catalog.ensurePermission(db, resource.id, action);
      created.push(code);
    }
  }
  return { created };
}
