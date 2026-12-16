// Advanced Planning: resources, events and search types. Keep this file free of imports so manifests and tests can read it.
export const SOURCE_MODULE = "advanced_planning";

export const ADVANCED_PLANNING_RESOURCES = Object.freeze({
  module: "iam.advanced-planning",
  overview: "iam.advanced-planning.overview",
  admin: "iam.advanced-planning.admin",
  demand: "iam.advanced-planning.demand",
  parameters: "iam.advanced-planning.parameters",
  runs: "iam.advanced-planning.runs",
  release: "iam.advanced-planning.release",
  settings: "iam.advanced-planning.settings",
  previews: "iam.advanced-planning.previews", // seeing and building plan previews, changing planning inputs
  commit: "iam.advanced-planning.commit", // turning a preview into the plan (the plan owner)
});

// { code, description } each. Register them with the event framework when the module publishes events.
export const ADVANCED_PLANNING_EVENT_TYPES = [
  { code: "ApDemandChanged", description: "A demand line was created, changed, cancelled or imported." },
  { code: "ApRunCreated", description: "A planning run was saved." },
  { code: "ApForecastChanged", description: "A forecast line was saved, imported or deleted." },
  { code: "ApPlannedOrderChanged", description: "A planned order was proposed, changed, firmed, merged, split or cancelled." },
  { code: "ApPlannedOrderReleased", description: "A planned order was released as a work order or a requisition." },
  { code: "PlanAlertRaised", description: "The plan watcher found the committed plan broken by a change (plan.alert.raised)." },
  { code: "PlanAlertCleared", description: "A plan alert cleared: the committed plan no longer breaks that way (plan.alert.cleared)." },
  { code: "PlanPreviewReady", description: "A plan preview finished building (plan.preview.ready)." },
  { code: "ApItemParamsChanged", description: "The planning parameters of an item were saved (item_params.changed)." },
  { code: "PlanCommitted", description: "The plan owner turned a plan preview into the plan (plan.committed)." },
];

// { code, name, description } each. Also register the search type in access-control/registry.js for protected records.
export const SEARCH_OBJECT_TYPES = [];
