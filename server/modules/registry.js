import { defineModule } from "./define.js";

const MODULES = new Map();

export function registerModule(manifest) {
  const module = defineModule(manifest);
  if (MODULES.has(module.code)) throw new Error(`Module ${module.code} is already registered`);
  MODULES.set(module.code, module);
  return module;
}

export function getModule(code) {
  return MODULES.get(String(code)) || null;
}

export function listModules() {
  return [...MODULES.values()];
}

// Checks that hold across manifests. Returns a list of problems (empty = consistent).
export function checkModuleSet(modules = listModules()) {
  const problems = [];
  const codes = new Set(modules.map((m) => m.code));
  const owner = new Map();
  for (const m of modules) {
    for (const dep of m.dependsOn) if (!codes.has(dep)) problems.push(`${m.code} depends on unknown module ${dep}`);
    for (const field of ["permissionResources", "searchTypes", "eventTypes", "numberingTypes", "accessObjectTypes"]) {
      for (const value of m[field]) {
        const key = `${field}:${value}`;
        if (owner.has(key) && owner.get(key) !== m.code) problems.push(`${field} ${value} claimed by ${owner.get(key)} and ${m.code}`);
        owner.set(key, m.code);
      }
    }
  }
  return problems;
}
