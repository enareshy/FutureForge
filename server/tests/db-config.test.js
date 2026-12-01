import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { databaseConfig, sslMode, sslOptions } from "../db-config.js";

const ENV = ["PGSSL", "PGSSLROOTCERT", "DATABASE_URL", "PGHOST", "PGDATABASE"];

function withEnv(values, fn) {
  const before = Object.fromEntries(ENV.map((n) => [n, process.env[n]]));
  try {
    for (const n of ENV) delete process.env[n];
    Object.assign(process.env, values);
    return fn();
  } finally {
    for (const n of ENV) {
      if (before[n] === undefined) delete process.env[n];
      else process.env[n] = before[n];
    }
  }
}

function caFile() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ca-")), "ca.pem");
  fs.writeFileSync(file, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
  return file;
}

describe("database TLS settings", () => {
  test("names map to the four modes; legacy truthy values still mean TLS without verification", () => {
    assert.equal(sslMode(undefined), "disable");
    assert.equal(sslMode(""), "disable");
    for (const v of ["0", "false", "no", "disable"]) assert.equal(sslMode(v), "disable");
    for (const v of ["1", "true", "yes", "require", "REQUIRE", "prefer", "allow"]) assert.equal(sslMode(v), "require");
    assert.equal(sslMode("verify-ca"), "verify-ca");
    assert.equal(sslMode("verify-full"), "verify-full");
    assert.throws(() => sslMode("maybe"), /Unsupported PGSSL/);
  });

  test("require encrypts without checking, the verify modes check", () => {
    assert.equal(sslOptions("disable"), undefined);
    assert.deepEqual(sslOptions("require"), { rejectUnauthorized: false });
    const full = sslOptions("verify-full");
    assert.equal(full.rejectUnauthorized, true);
    assert.equal(full.checkServerIdentity, undefined, "verify-full keeps the host name check");
    const ca = sslOptions("verify-ca");
    assert.equal(ca.rejectUnauthorized, true);
    assert.equal(typeof ca.checkServerIdentity, "function");
    assert.equal(ca.checkServerIdentity("any", {}), undefined);
  });

  test("a CA file is read for the verify modes and an unreadable one is an error", () => {
    const file = caFile();
    assert.match(sslOptions("verify-full", file).ca, /BEGIN CERTIFICATE/);
    assert.throws(() => sslOptions("verify-full", path.join(path.dirname(file), "missing.pem")), /PGSSLROOTCERT .* cannot be read/);
  });

  test("the discrete variables drive the connection", () => {
    const file = caFile();
    const config = withEnv({ PGHOST: "db.internal", PGSSL: "verify-full", PGSSLROOTCERT: file }, () => databaseConfig());
    assert.equal(config.host, "db.internal");
    assert.equal(config.ssl.rejectUnauthorized, true);
    assert.match(config.ssl.ca, /BEGIN CERTIFICATE/);
    assert.equal(withEnv({}, () => databaseConfig().ssl), undefined);
    assert.deepEqual(withEnv({ PGSSL: "require" }, () => databaseConfig().ssl), { rejectUnauthorized: false });
  });

  test("a URL keeps its old default (TLS, no checks) unless it asks for something else", () => {
    const file = caFile();
    assert.deepEqual(withEnv({ DATABASE_URL: "postgres://u:p@h:5432/d" }, () => databaseConfig().ssl), { rejectUnauthorized: false });
    assert.equal(withEnv({ DATABASE_URL: "postgres://u:p@h:5432/d?sslmode=disable" }, () => databaseConfig().ssl), undefined);
    const verified = withEnv({ DATABASE_URL: `postgres://u:p@h:5432/d?sslmode=verify-full&sslrootcert=${encodeURIComponent(file)}` }, () => databaseConfig());
    assert.equal(verified.ssl.rejectUnauthorized, true);
    assert.match(verified.ssl.ca, /BEGIN CERTIFICATE/);
    assert.equal(verified.database, "d");
  });
});
