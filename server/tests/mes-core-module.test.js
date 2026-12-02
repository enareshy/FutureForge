process.env.FILE_STORAGE_PROVIDER = "memory";

import { runModuleContract } from "./module-contract.js";

// The standard contract every product module must meet: licensed per customer, department-scoped, metered.
runModuleContract({ code: "mes_core", prefix: "/api/v1/mes-core", healthPath: "/health", resource: "iam.mes-core.overview" });
