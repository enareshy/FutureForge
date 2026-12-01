// Usage: node scripts/new-module.js <code> "<Name>" ["<description>"] [--dry-run]
// Creates a product module skeleton and registers it. See docs/MODULE_BUILDER_GUIDE.md.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { plan, apply, checkPlan } from "../server/modules/scaffold.js";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const dry = process.argv.includes("--dry-run");
const [code, title, description] = args;
if (!code) {
  console.error('Usage: node scripts/new-module.js <code> "<Name>" ["<description>"] [--dry-run]');
  process.exit(2);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
try {
  const planned = plan(root, code, title, description || "");
  checkPlan(planned);
  if (dry) {
    for (const f of planned.files) console.log("would create", path.relative(root, f.path));
    for (const e of planned.edits) console.log("would register in", path.relative(root, e.path));
  } else {
    for (const f of apply(planned)) console.log("created", path.relative(root, f));
    console.log(`\nRegistered ${code}. Next: node --test server/tests/${planned.names.dir}-module.test.js, then see docs/MODULE_BUILDER_GUIDE.md`);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
