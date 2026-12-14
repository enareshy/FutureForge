// Writes a schema snapshot of one database to a file (see server/tests/schema-snapshot.js).
//
//   PGHOST=... PGPORT=... PGUSER=... PGPASSWORD=... node scripts/schema-snapshot.js <database> <output-file> [excluded-table ...]
//
// Used to capture the committed baseline that migration 0001 must reproduce, and to inspect a database by hand.
import { writeFileSync } from "node:fs";
import pg from "pg";
import { snapshotSchema, summarise } from "../server/tests/schema-snapshot.js";

const [database, output, ...excluded] = process.argv.slice(2);
if (!database || !output) {
  console.error("usage: node scripts/schema-snapshot.js <database> <output-file> [excluded-table ...]");
  process.exit(2);
}
const client = new pg.Client({
  host: process.env.PGHOST || "127.0.0.1",
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || "postgres",
  password: process.env.PGPASSWORD,
  database,
});
await client.connect();
try {
  const version = (await client.query("SHOW server_version")).rows[0].server_version;
  const lines = await snapshotSchema(client, { excludeTables: excluded });
  const header = [`# schema snapshot (PostgreSQL ${version.split(".")[0]})`, `# ${JSON.stringify(summarise(lines))}`];
  writeFileSync(output, `${header.join("\n")}\n${lines.join("\n")}\n`);
  console.log(`${lines.length} objects written to ${output}`, summarise(lines));
} finally {
  await client.end();
}
