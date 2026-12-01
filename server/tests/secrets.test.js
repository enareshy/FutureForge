import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadFileSecrets } from "../secrets.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "secrets-"));
}

describe("secrets from files", () => {
  test("NAME_FILE becomes NAME, with the trailing newline removed", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "auth"), "s3cret-value\n");
    const env = { HELIX_AUTH_SECRET_FILE: path.join(dir, "auth") };
    assert.deepEqual(loadFileSecrets(env), ["HELIX_AUTH_SECRET"]);
    assert.equal(env.HELIX_AUTH_SECRET, "s3cret-value");
  });

  test("only secret-like names are read this way; others are left alone", () => {
    const env = { INTEGRATION_FILE: "/does/not/exist", SOMETHING_FILE: "/nope" };
    assert.deepEqual(loadFileSecrets(env), []);
    assert.equal(env.INTEGRATION, undefined);
  });

  test("setting both the value and the file is an error that names the variable but not the value", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "p"), "from-file");
    const env = { PGPASSWORD: "from-env", PGPASSWORD_FILE: path.join(dir, "p") };
    assert.throws(() => loadFileSecrets(env), (error) => /PGPASSWORD/.test(error.message) && !/from-env|from-file/.test(error.message));
  });

  test("an unreadable file stops the start with a clear message", () => {
    assert.throws(() => loadFileSecrets({ FILE_SIGNING_SECRET_FILE: path.join(tmp(), "missing") }), /FILE_SIGNING_SECRET_FILE points at .* cannot be read/);
  });

  test("a secrets directory fills variables, skips dot entries and subdirectories, and never overrides a set variable", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "AI_SYNC_SECRET"), "sync\n");
    fs.writeFileSync(path.join(dir, "PGPASSWORD"), "db-from-dir\n");
    fs.writeFileSync(path.join(dir, "not a name"), "x");
    fs.writeFileSync(path.join(dir, "..data"), "kubernetes bookkeeping");
    fs.mkdirSync(path.join(dir, "SUBDIR"));
    const env = { HELIX_SECRETS_DIR: dir, PGPASSWORD: "already-set" };
    assert.deepEqual(loadFileSecrets(env), ["AI_SYNC_SECRET"]);
    assert.equal(env.AI_SYNC_SECRET, "sync");
    assert.equal(env.PGPASSWORD, "already-set");
    assert.equal(env["not a name"], undefined);
    assert.equal(env.SUBDIR, undefined);
  });

  test("an unreadable secrets directory is an error", () => {
    assert.throws(() => loadFileSecrets({ HELIX_SECRETS_DIR: path.join(tmp(), "gone") }), /HELIX_SECRETS_DIR .* cannot be read/);
  });

  test("the entry point loads secrets before the application reads its environment, and logs names only", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "HELIX_AUTH_SECRET"), "top-secret-value\n");
    const probe = path.join(dir, "probe.mjs");
    fs.writeFileSync(
      probe,
      `import ${JSON.stringify(pathToFileURL(path.join(here, "..", "secrets-init.js")).href)};\nconsole.log("seen=" + process.env.HELIX_AUTH_SECRET);\n`
    );
    const run = spawnSync(process.execPath, [probe], { env: { PATH: process.env.PATH, HELIX_SECRETS_DIR: dir }, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /seen=top-secret-value/);
    assert.match(run.stderr, /loaded from files: HELIX_AUTH_SECRET/);
    assert.ok(!run.stderr.includes("top-secret-value"));
    const bad = spawnSync(process.execPath, [probe], { env: { PATH: process.env.PATH, HELIX_SECRETS_DIR: path.join(dir, "gone") }, encoding: "utf8" });
    assert.equal(bad.status, 1);
  });
});
