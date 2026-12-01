// Secrets from files, so they do not have to sit in environment variables (visible in /proc, crash dumps, `kubectl describe`
// of careless manifests). Two conventions, both optional, applied once at process start before anything reads the environment:
//
//   <NAME>_FILE=/path     the value of <NAME> is the content of that file (Docker and Kubernetes style), for names that
//                         end in SECRET, PASSWORD, KEY, TOKEN or URL. Setting both <NAME> and <NAME>_FILE is an error.
//   HELIX_SECRETS_DIR=/d  every file in the directory becomes an environment variable named like the file (a mounted
//                         Kubernetes secret, a Vault agent output). A variable that is already set is left alone.
//
// The cloud profiles fill the mounted secret from AWS Secrets Manager (External Secrets); on-prem mounts a Kubernetes secret
// or a file from the customer's own vault. The application only ever sees files.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const SECRET_NAME = /(SECRET|PASSWORD|KEY|TOKEN|URL)$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const clean = (text) => String(text).replace(/\r?\n$/, "");

export function loadFileSecrets(env = process.env, { read = (p) => readFileSync(p, "utf8"), list = readdirSync, isFile = (p) => statSync(p).isFile() } = {}) {
  const loaded = [];

  for (const [key, path] of Object.entries(env)) {
    if (!key.endsWith("_FILE") || !path) continue;
    const name = key.slice(0, -"_FILE".length);
    if (!SECRET_NAME.test(name)) continue;
    if (env[name] !== undefined && env[name] !== "") {
      throw new Error(`Both ${name} and ${key} are set; use one of them`);
    }
    let content;
    try {
      content = read(path);
    } catch (error) {
      throw new Error(`${key} points at ${path}, which cannot be read (${error.code || error.message})`);
    }
    env[name] = clean(content);
    loaded.push(name);
  }

  const dir = env.HELIX_SECRETS_DIR;
  if (dir) {
    let entries;
    try {
      entries = list(dir);
    } catch (error) {
      throw new Error(`HELIX_SECRETS_DIR ${dir} cannot be read (${error.code || error.message})`);
    }
    for (const entry of entries.sort()) {
      // Kubernetes secret volumes also hold dot entries (..data and timestamped directories): not secrets.
      if (entry.startsWith(".") || !ENV_NAME.test(entry)) continue;
      const path = join(dir, entry);
      if (!isFile(path)) continue;
      if (env[entry] !== undefined && env[entry] !== "") continue;
      env[entry] = clean(read(path));
      loaded.push(entry);
    }
  }
  return loaded;
}
