// Projects: resources, events and search types. Keep this file free of imports so manifests and tests can read it.
// A project is a customer contract (docs/superpowers/specs/2026-12-30-projects-design.md): sales opens it first and every project-owned record carries it.
export const SOURCE_MODULE = "projects";

export const PROJECTS_RESOURCES = Object.freeze({
  module: "iam.projects",
  overview: "iam.projects.overview",
  admin: "iam.projects.admin",
  projects: "iam.projects.projects", // opening and keeping projects (create/update); read for everyone with a persona
  close: "iam.projects.close", // closing, losing or cancelling a project (execute)
  expenses: "iam.projects.expenses", // other direct costs on a project
  costs: "iam.projects.costs", // cost, margin and invoice shares
});

export const PROJECT_OBJECT = "project";
export const PROJECT_STATUSES = ["ENQUIRY", "QUOTED", "WON", "IN_PRODUCTION", "DELIVERED", "CLOSED", "LOST", "CANCELLED"];
export const OPEN_STATUSES = ["ENQUIRY", "QUOTED", "WON", "IN_PRODUCTION", "DELIVERED"];
// The automatic moves go forward only, in this order.
export const FORWARD = ["ENQUIRY", "QUOTED", "WON", "IN_PRODUCTION", "DELIVERED"];
export const EXPENSE_KINDS = ["SUBCONTRACT", "FREIGHT", "TRAVEL", "COMMISSIONING", "OTHER"];

// { code, description } each. Register them with the event framework when the module publishes events.
export const PROJECTS_EVENT_TYPES = [
  { code: "ProjectCreated", description: "A project (customer contract) was opened." },
  { code: "ProjectChanged", description: "A project's details, manager or team changed." },
  { code: "ProjectStatusChanged", description: "A project moved to another status." },
  { code: "ProjectExpenseRecorded", description: "An other direct cost was recorded on a project." },
  { code: "ProjectProductCopied", description: "A product was copied into a project to be changed there." },
  { code: "ProjectProductCorrected", description: "A correction to a product a project owns or uses was released." },
];

// { code, name, description } each. Also register the search type in access-control/registry.js for protected records.
export const SEARCH_OBJECT_TYPES = [{ code: "project", name: "Projects", description: "Customer contracts by number, name, customer and contract number." }];
