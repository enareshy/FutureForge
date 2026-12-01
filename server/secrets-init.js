// Import this first (before any module that reads the environment) in every entry point:
//   import "./secrets-init.js";
// ES modules evaluate imports in order, so the secrets are in place before the rest of the application loads.
import { loadFileSecrets } from "./secrets.js";

try {
  const names = loadFileSecrets();
  // Names only, never values.
  if (names.length) console.error(`[secrets] loaded from files: ${names.join(", ")}`);
} catch (error) {
  console.error(`[secrets] ${error.message}`);
  process.exit(1);
}
