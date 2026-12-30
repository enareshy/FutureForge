import { registerModule, listModules } from "./registry.js";
import pdm from "./manifests/pdm.js";
import bom from "./manifests/bom.js";
import changeManagement from "./manifests/change_management.js";
import mesCore from "./manifests/mes_core.js";
import requirements from "./manifests/requirements.js";
import requirementPdm from "./manifests/requirement_pdm.js";
import requirementManufacturing from "./manifests/requirement_manufacturing.js";
import verificationValidation from "./manifests/verification_validation.js";
import manufacturingQuality from "./manifests/manufacturing_quality.js";
import predictiveIntelligence from "./manifests/predictive_intelligence.js";
import digitalThread from "./manifests/digital_thread.js";
import standardsExchange from "./manifests/standards_exchange.js";
import procurement from "./manifests/procurement.js";
import advancedPlanning from "./manifests/advanced_planning.js";
import sales from "./manifests/sales.js";
import projects from "./manifests/projects.js";
// scaffold:import

export { getModule, listModules, checkModuleSet } from "./registry.js";
export { defineModule } from "./define.js";

let loaded = false;
export function loadModules() {
  if (!loaded) {
    [pdm, bom, changeManagement, mesCore, requirements, requirementPdm, requirementManufacturing, verificationValidation, manufacturingQuality, predictiveIntelligence, digitalThread, standardsExchange, procurement, advancedPlanning, sales, projects /* scaffold:list */].forEach(registerModule);
    loaded = true;
  }
  return listModules();
}
