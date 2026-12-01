// Module scaffold: plans (and optionally writes) the files and registration edits for a new product module.
//
//   node scripts/new-module.js <code> "<Name>" ["<description>"]
//
// <code> is lower_snake_case and doubles as the deployment feature code (for example `mes_core`). The scaffold creates
//   server/services/<dir>/constants.js        resources, events, search types
//   server/services/<dir>/router-<dir>.js     a router with a health route behind the standard gates
//   server/modules/manifests/<code>.js        the manifest (licensed per customer)
//   server/tests/<dir>-module.test.js         the standard module contract test
// and registers the module at the `scaffold:` markers: manifest list, feature catalog, enforced entitlement list, app mount.
// `plan` is pure; `apply` writes. Both refuse to run if a marker is missing or the module already exists.
import fs from "node:fs";
import path from "node:path";

const CODE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$|^[a-z][a-z0-9]{2,}$/;

export function names(code, title) {
  if (!CODE.test(code)) throw new Error(`Module code must be lower_snake_case (for example mes_core); got '${code}'`);
  const dir = code.replace(/_/g, "-");
  const pascal = code.split("_").map((p) => p[0].toUpperCase() + p.slice(1)).join("");
  const camel = pascal[0].toLowerCase() + pascal.slice(1);
  return { code, dir, pascal, camel, upper: code.toUpperCase(), title: title || pascal, resource: `iam.${dir}` };
}

function constantsFile(n) {
  return `// ${n.title}: resources, events and search types. Keep this file free of imports so manifests and tests can read it.
export const SOURCE_MODULE = "${n.code}";

export const ${n.upper}_RESOURCES = Object.freeze({
  module: "${n.resource}",
  overview: "${n.resource}.overview",
  admin: "${n.resource}.admin",
});

// { code, description } each. Register them with the event framework when the module publishes events.
export const ${n.upper}_EVENT_TYPES = [];

// { code, name, description } each. Also register the search type in access-control/registry.js for protected records.
export const SEARCH_OBJECT_TYPES = [];
`;
}

function routerFile(n) {
  return `// ${n.title} API. Mounted by app.js behind the standard chain: authentication, usage metering, the customer's module
// licence and the installation entitlement. Inside the router, use the scoped guard so department users reach their own
// records, and follow the record recipe in docs/ACCESS_MANAGEMENT.md for every record type you add.
import { createScopedGuard } from "../access-control/guard.js";
import { ${n.upper}_RESOURCES as R, SOURCE_MODULE } from "./constants.js";

export function create${n.pascal}Router({ express, db, authAsync, wrap }) {
  const router = express.Router();
  const scoped = createScopedGuard(db);

  router.get(
    "/health",
    authAsync,
    scoped(R.overview, undefined, "read"),
    wrap(async (_req, res) => res.json({ status: "ok", source_module: SOURCE_MODULE }))
  );

  return router;
}
`;
}

function manifestFile(n, description) {
  return `import { ${n.upper}_RESOURCES, ${n.upper}_EVENT_TYPES, SEARCH_OBJECT_TYPES } from "../../services/${n.dir}/constants.js";

export default {
  code: "${n.code}",
  name: ${JSON.stringify(n.title)},
  description: ${JSON.stringify(description || "")},
  resourcePrefix: "${n.resource}",
  licensing: "licensed",
  dependsOn: [],
  permissionResources: Object.values(${n.upper}_RESOURCES),
  navigation: [],
  searchTypes: SEARCH_OBJECT_TYPES.map((t) => t.code),
  eventTypes: ${n.upper}_EVENT_TYPES.map((t) => t.code),
  accessObjectTypes: [],
};
`;
}

function testFile(n) {
  return `process.env.FILE_STORAGE_PROVIDER = "memory";

import { runModuleContract } from "./module-contract.js";

// The standard contract every product module must meet: licensed per customer, department-scoped, metered.
runModuleContract({ code: "${n.code}", prefix: "/api/v1/${n.dir}", healthPath: "/health", resource: "${n.resource}.overview" });
`;
}

export function plan(root, code, title, description = "") {
  const n = names(code, title);
  const r = (...p) => path.join(root, ...p);
  const files = [
    { path: r("server", "services", n.dir, "constants.js"), content: constantsFile(n) },
    { path: r("server", "services", n.dir, `router-${n.dir}.js`), content: routerFile(n) },
    { path: r("server", "modules", "manifests", `${n.code}.js`), content: manifestFile(n, description) },
    { path: r("server", "tests", `${n.dir}-module.test.js`), content: testFile(n) },
  ];
  const edits = [
    { path: r("server", "modules", "index.js"), marker: "// scaffold:import", insertBefore: `import ${n.camel} from "./manifests/${n.code}.js";\n` },
    { path: r("server", "modules", "index.js"), marker: "/* scaffold:list */", insertBefore: `, ${n.camel}`, inline: true },
    {
      path: r("server", "services", "deployment", "constants.js"),
      marker: "// scaffold:feature",
      insertBefore: `{ feature_code: ${JSON.stringify(n.code)}, name: ${JSON.stringify(n.title)}, category: "modules", min_edition: "enterprise", sort_order: 500, description: ${JSON.stringify(description || n.title)} },\n  `,
    },
    { path: r("server", "services", "deployment", "constants.js"), marker: "/* scaffold:enforced */", insertBefore: `, ${JSON.stringify(n.code)}`, inline: true },
    { path: r("server", "app.js"), marker: "// scaffold:import", insertBefore: `import { create${n.pascal}Router } from "./services/${n.dir}/router-${n.dir}.js";\n` },
    {
      path: r("server", "app.js"),
      marker: "// scaffold:mount",
      insertBefore: `const ${n.camel}Router = create${n.pascal}Router({ express, db, authAsync, wrap });\n  app.use("/api/${n.dir}", ...entitled(${JSON.stringify(n.code)}), ${n.camel}Router);\n  app.use("/api/v1/${n.dir}", ...entitled(${JSON.stringify(n.code)}), ${n.camel}Router);\n  `,
    },
  ];
  return { names: n, files, edits };
}

function check(planned, read = (p) => fs.readFileSync(p, "utf8"), exists = (p) => fs.existsSync(p)) {
  for (const file of planned.files) {
    if (exists(file.path)) throw new Error(`${file.path} already exists; this module looks scaffolded already`);
  }
  for (const edit of planned.edits) {
    if (!exists(edit.path)) throw new Error(`Cannot register: ${edit.path} is missing`);
    const text = read(edit.path);
    if (!text.includes(edit.marker)) throw new Error(`Cannot register: marker '${edit.marker}' not found in ${edit.path}`);
    if (text.includes(planned.names.camel + "Router") && edit.path.endsWith("app.js")) {
      throw new Error(`app.js already mounts ${planned.names.camel}Router`);
    }
  }
}

export function apply(planned) {
  check(planned);
  for (const file of planned.files) {
    fs.mkdirSync(path.dirname(file.path), { recursive: true });
    fs.writeFileSync(file.path, file.content);
  }
  for (const edit of planned.edits) {
    const raw = fs.readFileSync(edit.path, "utf8");
    const crlf = raw.includes("\r\n");
    let text = crlf ? raw.replace(/\r\n/g, "\n") : raw;
    if (edit.inline) text = text.replace(` ${edit.marker}`, `${edit.insertBefore} ${edit.marker}`);
    else text = text.replace(edit.marker, `${edit.insertBefore}${edit.marker}`);
    fs.writeFileSync(edit.path, crlf ? text.replace(/\n/g, "\r\n") : text);
  }
  return planned.files.map((f) => f.path);
}

export { check as checkPlan };
