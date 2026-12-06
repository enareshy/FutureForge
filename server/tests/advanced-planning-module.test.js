process.env.FILE_STORAGE_PROVIDER = "memory";

import { runModuleContract } from "./module-contract.js";

// The standard contract every product module must meet: licensed per customer, department-scoped, metered.
runModuleContract({ code: "advanced_planning", prefix: "/api/v1/advanced-planning", healthPath: "/health", resource: "iam.advanced-planning.overview" });
