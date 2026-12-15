// npm run sample:seed [-- --reset]
//
// Loads the sample company (a small pump manufacturer in its own customer) into the database the usual PG* settings point at.
// SAMPLE_PASSWORD is the password of every sample user; SAMPLE_ADMIN_USER / SAMPLE_ADMIN_PASSWORD is a platform administrator to
// build with. See docs/PERSONAS.md.
import "../../server/secrets-init.js";
import { openDatabase } from "../../server/db.js";
import { seedSampleCompany } from "./seed-sample-company.ts";

const reset = process.argv.includes("--reset");
const password = process.env.SAMPLE_PASSWORD ?? "";
if (!password) {
  console.error("Set SAMPLE_PASSWORD (the password every sample user will have), then run this again.");
  process.exit(2);
}
if (!process.env.SAMPLE_ADMIN_PASSWORD) {
  console.error("Set SAMPLE_ADMIN_USER and SAMPLE_ADMIN_PASSWORD (a platform administrator, used to build the company).");
  process.exit(2);
}

const db = openDatabase();
try {
  const result = await seedSampleCompany(db, { password, reset, log: (line) => console.log(line) });
  console.log(`\nSample company "${result.code}" is ready (${(result.load_ms / 1000).toFixed(1)} s to load, ${(result.ms / 1000).toFixed(1)} s with starting the application).`);
  console.log("Things loaded:", result.counts);
  console.log("\nSample users (all with SAMPLE_PASSWORD) and where each one starts:");
  for (const u of result.users) console.log(`  ${u.username.padEnd(28)} ${u.persona.padEnd(20)} ${u.home_path}`);
  console.log("  sample.admin                 (administrator of the sample company)");
} catch (err) {
  console.error(`\nThe sample company could not be loaded: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await db.close();
  process.exit(process.exitCode ?? 0);
}
