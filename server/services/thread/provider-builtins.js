// Registers the built-in digital thread providers. Kept separate from the
// registry so provider modules can import registry helpers without a cycle.
import { registerProvider } from "./providers.js";
import { objectProvider } from "./provider-object.js";
import { pdmProvider } from "./provider-pdm.js";
import { bomProvider } from "./provider-bom.js";
import { mesCoreProvider } from "./provider-mes.js";
import { projectsProvider } from "./provider-projects.js";

let registered = false;

export function registerBuiltinProviders() {
  if (registered) return ["object", "pdm", "bom", "mes-core", "projects"];
  registerProvider(objectProvider);
  registerProvider(pdmProvider);
  registerProvider(bomProvider);
  registerProvider(mesCoreProvider);
  registerProvider(projectsProvider);
  registered = true;
  return ["object", "pdm", "bom", "mes-core", "projects"];
}
