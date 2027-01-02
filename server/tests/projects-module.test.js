process.env.FILE_STORAGE_PROVIDER = "memory";

import { runModuleContract } from "./module-contract.js";

// The standard contract every product module must meet: licensed per customer, department-scoped, metered.
runModuleContract({ code: "projects", prefix: "/api/v1/projects", healthPath: "/health", resource: "iam.projects.overview" });
