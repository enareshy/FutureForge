// Data model phase 1, step 4: the list of synchronous-bridge callers can only shrink.
// A source file (tests excluded) may use the bridge less over time, never more, and no new file may start using it.
// After converting callers to the asynchronous layer, run: node scripts/sync-bridge-callers.js --write
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scan, category } from "../../scripts/sync-bridge-callers.js";

const baseline = JSON.parse(readFileSync(new URL("./fixtures/sync-bridge-callers.json", import.meta.url), "utf8"));

test("no source file gains synchronous bridge calls", () => {
  const found = scan();
  const worse = [];
  for (const [file, v] of Object.entries(found)) {
    if (category(file) === "test") continue;
    const allowed = baseline[file] || 0;
    if (v.calls > allowed) worse.push(`${file}: ${v.calls} calls, baseline ${allowed}`);
  }
  assert.deepEqual(worse, [], "use the asynchronous layer (server/db-async.js) in new code; see docs/ASYNC_DB.md");
});

test("the baseline does not list files that no longer use the bridge", () => {
  const found = scan();
  const stale = Object.keys(baseline).filter((f) => category(f) !== "test" && !found[f]);
  assert.deepEqual(stale, [], "regenerate with: node scripts/sync-bridge-callers.js --write");
});
