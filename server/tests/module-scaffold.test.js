import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { names, plan, apply, checkPlan } from "../modules/scaffold.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MARKED = ["server/modules/index.js", "server/services/deployment/constants.js", "server/app.js"];

function copyOfMarkedFiles() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scaffold-"));
  for (const rel of MARKED) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(repo, rel), path.join(root, rel));
  }
  return root;
}

describe("module scaffold", () => {
  test("names are derived from the code and bad codes are refused", () => {
    const n = names("mes_core", "MES core");
    assert.deepEqual([n.dir, n.pascal, n.camel, n.upper, n.resource], ["mes-core", "MesCore", "mesCore", "MES_CORE", "iam.mes-core"]);
    for (const bad of ["MesCore", "mes core", "1mes", "mes-core", "", "x"]) assert.throws(() => names(bad), /lower_snake_case/);
  });

  test("every registration marker exists in the shipped files", () => {
    const planned = plan(repo, "demo_module", "Demo module");
    // The files to create do not exist yet; the markers must.
    for (const edit of planned.edits) assert.ok(fs.readFileSync(edit.path, "utf8").includes(edit.marker), `${edit.marker} missing in ${edit.path}`);
    for (const file of planned.files) assert.equal(fs.existsSync(file.path), false);
  });

  test("a scaffold applied to a copy registers the module and produces valid JavaScript", () => {
    const root = copyOfMarkedFiles();
    const planned = plan(root, "demo_module", "Demo module", "A module made by the scaffold");
    const written = apply(planned);
    assert.equal(written.length, 4);
    const index = fs.readFileSync(path.join(root, "server/modules/index.js"), "utf8");
    assert.match(index, /import demoModule from "\.\/manifests\/demo_module\.js";/);
    assert.match(index, /, demoModule \/\* scaffold:list \*\//); // appended after whatever modules ship
    const constants = fs.readFileSync(path.join(root, "server/services/deployment/constants.js"), "utf8");
    assert.match(constants, /feature_code: "demo_module"/);
    assert.match(constants, /, "demo_module" \/\* scaffold:enforced \*\//);
    const app = fs.readFileSync(path.join(root, "server/app.js"), "utf8");
    assert.match(app, /entitled\("demo_module"\), demoModuleRouter/);
    for (const file of [...written, ...MARKED.map((r) => path.join(root, r))]) {
      const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
      assert.equal(check.status, 0, `${file}: ${check.stderr}`);
    }
  });

  test("a module cannot be scaffolded twice", () => {
    const root = copyOfMarkedFiles();
    apply(plan(root, "demo_module", "Demo module"));
    assert.throws(() => checkPlan(plan(root, "demo_module", "Demo module")), /already exists/);
  });

  test("a missing marker stops the scaffold before anything is written", () => {
    const root = copyOfMarkedFiles();
    const file = path.join(root, "server/app.js");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("// scaffold:mount", "// gone"));
    const planned = plan(root, "demo_module", "Demo module");
    assert.throws(() => apply(planned), /marker '\/\/ scaffold:mount' not found/);
    assert.equal(fs.existsSync(path.join(root, "server/modules/manifests/demo_module.js")), false);
  });
});
