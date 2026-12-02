import { registerModule, listModules } from "./registry.js";
import pdm from "./manifests/pdm.js";
import bom from "./manifests/bom.js";
import changeManagement from "./manifests/change_management.js";
import mesCore from "./manifests/mes_core.js";
// scaffold:import

export { getModule, listModules, checkModuleSet } from "./registry.js";
export { defineModule } from "./define.js";

let loaded = false;
export function loadModules() {
  if (!loaded) {
    [pdm, bom, changeManagement, mesCore /* scaffold:list */].forEach(registerModule);
    loaded = true;
  }
  return listModules();
}
