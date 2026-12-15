#!/usr/bin/env node
// Synthetic data loader and load test (data model phase 1, step 9). See docs/LOAD_TEST_DATA.md.
//
//   node ops/dataload/cli.js run   --profile quick     reset the shared load-test database, load, measure, write the report
//   node ops/dataload/cli.js reset                      drop and recreate the shared database (helix_test_loadtest)
//   node ops/dataload/cli.js load  --profile audit      load a profile into an empty database
//   node ops/dataload/cli.js test  --profile audit      (--scale N multiplies the item counts) measure an already loaded database (the profile must match what was loaded)
//
// Connection from the usual PG* variables (maintenance database `postgres`). The target is always helix_test_loadtest and the
// server must pass the test-server identity check; anything else is refused before any SQL runs.
import pg from "pg";
import { writeFileSync, mkdirSync } from "node:fs";
import { assertTestDatabase, assertTestServer } from "../../server/db-guard.js";
import { databaseConfig } from "../../server/db-config.js";
import { LOADTEST_DATABASE, profileNamed, PROFILES } from "./profiles.js";

const args = process.argv.slice(2);
const command = args[0];
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const log = (m) => console.log(`[dataload] ${m}`);

async function resetDatabase() {
  const name = assertTestDatabase(LOADTEST_DATABASE, { role: "load-test database", maintenanceDatabase: "postgres" });
  const admin = new pg.Client(databaseConfig("postgres"));
  await admin.connect();
  try {
    await assertTestServer(admin);
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`);
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  log(`created ${name}`);
}

async function openLoadDb({ migrate: doMigrate = false } = {}) {
  process.env.PGDATABASE = LOADTEST_DATABASE;
  delete process.env.DATABASE_URL;
  const { openDatabase, migrate } = await import("../../server/db.js");
  const db = openDatabase();
  if (doMigrate) {
    log("applying migrations");
    migrate(db);
    log("seeding the base data (users, roles, the Helix organisation: the HTTP pass signs in to it)");
    const { seedDatabase } = await import("../../server/seed.js");
    seedDatabase(db);
  }
  return db;
}

const stamp = () => new Date().toISOString().slice(0, 10);

async function main() {
  if (!["run", "reset", "load", "test"].includes(command)) {
    console.error(`usage: node ops/dataload/cli.js <run|reset|load|test> [--profile ${Object.keys(PROFILES).join("|")}] [--scale N]`);
    process.exit(2);
  }
  const profile = profileNamed(opt("profile", "quick"), opt("scale", "1"));
  process.env.FILE_STORAGE_PROVIDER = process.env.FILE_STORAGE_PROVIDER || "memory";
  let db;
  let loaded = null;
  try {
    if (command === "reset" || command === "run") await resetDatabase();
    if (command === "reset") return;
    db = await openLoadDb({ migrate: command === "run" || command === "load" });
    if (command === "run" || command === "load") {
      const { loadProfile } = await import("./loader.js");
      log(`loading profile ${profile.name}: ${profile.description}`);
      loaded = await loadProfile(db, profile, { log });
      log(`${loaded.rows} rows in ${(loaded.ms / 1000).toFixed(1)} s = ${loaded.rows_per_min} rows/min`);
      mkdirSync(new URL("../../data/loadtest/", import.meta.url), { recursive: true });
      writeFileSync(new URL("../../data/loadtest/loaded.json", import.meta.url), JSON.stringify(loaded, null, 2)); // what `test` measures later
      if (command === "load") return;
    } else {
      const { readFileSync } = await import("node:fs");
      loaded = JSON.parse(readFileSync(new URL("../../data/loadtest/loaded.json", import.meta.url), "utf8"));
    }
    const { runLoadTest } = await import("./run.js");
    const { renderMarkdown } = await import("./report.js");
    const report = await runLoadTest(db, profile, loaded, { log });
    mkdirSync(new URL("../../data/loadtest/", import.meta.url), { recursive: true });
    const json = `data/loadtest/report-${profile.name}-${stamp()}.json`;
    writeFileSync(new URL(`../../${json}`, import.meta.url), JSON.stringify(report, null, 2));
    const md = renderMarkdown(report);
    writeFileSync(new URL(`../../docs/LOAD_TEST_REPORT_${profile.name.toUpperCase()}.md`, import.meta.url), md);
    console.log("\n" + md.split("\n").slice(0, 40).join("\n"));
    process.exitCode = report.all_met ? 0 : 1;
  } finally {
    if (db) await db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
