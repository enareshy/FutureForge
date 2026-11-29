// Pure logic for the Getting started guide: what each checklist step means,
// how its status is derived from real data, and where to resume.
//
// Statuses
//   verified     the data exists (checked on the server or in the AI service)
//   reviewed     an administrator confirmed a review step (not machine-verified)
//   skipped      an optional step the administrator chose to skip
//   pending      still to do
//   checking     the AI service has not answered yet
//   unverifiable cannot be checked right now (the AI service did not answer)
//   info         informational; cannot be verified automatically

export const SCREENS = [
  { id: "welcome", label: "Welcome" },
  { id: "organization", label: "Organization" },
  { id: "people", label: "People & access" },
  { id: "modules", label: "Modules" },
  { id: "data", label: "Getting data in" },
  { id: "finish", label: "Finish" },
];

// Order matters: it is the checklist order and the resume order.
export const STEP_META = {
  org_company: {
    title: "Set up your company",
    help: "Create at least one company-level organization under your tenant.",
    screen: "organization",
  },
  org_structure: {
    title: "Add business units, plants, sites or departments",
    help: "Optional. Mirror how your company is organized so users and data can be scoped.",
    screen: "organization",
  },
  admin_review: {
    title: "Review administrator permissions",
    help: "Confirm what your administrator role allows and what it means.",
    screen: "people",
  },
  users: {
    title: "Add more users",
    help: "Optional. Create accounts for colleagues and give them roles.",
    screen: "people",
    to: "/users",
  },
  modules_review: {
    title: "Review available modules",
    help: "See which capabilities are enabled in your environment.",
    screen: "modules",
  },
  knowledge_source: {
    title: "Create a knowledge source",
    help: "Optional. A source is a collection of documents the AI assistant can answer from.",
    screen: "data",
    to: "/ai/knowledge",
  },
  product_data: {
    title: "Explore product and BOM data",
    help: "Optional. Product items appear here once product data is available to the AI platform.",
    screen: "data",
    to: "/ai/product",
  },
  quality_data: {
    title: "Review manufacturing and quality information",
    help: "Optional. Plants, issues and inspections appear here once the data is available.",
    screen: "data",
    to: "/ai/manufacturing-quality",
  },
  assistant: {
    title: "Open the AI Knowledge Assistant",
    help: "Ask a question about your documents. This cannot be tracked automatically.",
    screen: "data",
    to: "/ai/chat",
  },
  use_case: {
    title: "Try a business scenario",
    help: "For example compare two BOM revisions. This cannot be tracked automatically.",
    screen: "data",
    to: "/ai/product",
  },
};

export const STATUS_LABEL = {
  verified: "Verified",
  reviewed: "Reviewed",
  skipped: "Skipped",
  pending: "To do",
  checking: "Checking…",
  unverifiable: "Can't check right now",
  info: "Not tracked",
};

// `ai` is { reachable, sources, productItems, quality } where each count is a
// number, or null when it could not be read.
export function deriveChecklist(server, ai) {
  const aiFacts = ai || { reachable: false };
  const clientCount = {
    knowledge_source: aiFacts.sources,
    product_data: aiFacts.productItems,
    quality_data: aiFacts.quality,
  };
  return (server?.steps || []).map((step) => {
    const meta = STEP_META[step.id] || { title: step.id, help: "", screen: "finish" };
    let status = "pending";
    if (step.verify === "server") {
      status = step.verified ? "verified" : step.skipped ? "skipped" : "pending";
    } else if (step.verify === "ack") {
      status = step.reviewed ? "reviewed" : "pending";
    } else if (step.verify === "client") {
      const count = clientCount[step.id];
      if (aiFacts.loading) status = step.skipped ? "skipped" : "checking";
      else if (aiFacts.reachable && typeof count === "number") status = count >= 1 ? "verified" : step.skipped ? "skipped" : "pending";
      else status = step.skipped ? "skipped" : "unverifiable";
    } else {
      status = step.skipped ? "skipped" : "info";
    }
    return {
      id: step.id,
      required: step.required,
      skippable: step.skippable,
      verify: step.verify,
      ...meta,
      status,
      done: status === "verified" || status === "reviewed",
    };
  });
}

export function progressOf(items) {
  const tracked = items.filter((i) => i.verify !== "none");
  const done = tracked.filter((i) => i.done).length;
  return { done, total: tracked.length, percent: tracked.length ? Math.round((done / tracked.length) * 100) : 0 };
}

const OPEN = new Set(["pending", "unverifiable", "checking"]);

// Where to land when the guide is opened again. Required work comes first,
// then recommended work the administrator has not skipped, then the summary.
export function resumeScreen(items, started) {
  if (!started) return "welcome";
  const openRequired = items.find((i) => i.required && !i.done);
  if (openRequired) return openRequired.screen;
  const openOptional = items.find((i) => !i.required && OPEN.has(i.status));
  if (openOptional) return openOptional.screen;
  return "finish";
}

export function recommendedRemaining(items) {
  return items.filter((i) => !i.required && OPEN.has(i.status));
}

// Module catalog. Only pages that exist in this console are listed.
//   feature: deployment feature code that can switch the page off (or null)
//   kind:    "core" (this console) or "ai" (needs the AI service)
//   data:    which AI fact says whether the module has data to work with
export const MODULE_CATEGORIES = [
  {
    id: "knowledge",
    title: "Enterprise Knowledge and Search",
    modules: [
      {
        id: "knowledge",
        name: "Knowledge sources",
        purpose: "Collect engineering documents and let the AI assistant answer from them, with citations.",
        to: "/ai/knowledge",
        kind: "ai",
        data: "sources",
        setup: "Create a knowledge source, then upload documents. Indexing runs in the background.",
      },
      {
        id: "ai-search",
        name: "AI search",
        purpose: "Search the knowledge you are authorized to see.",
        to: "/ai/search",
        kind: "ai",
        data: "sources",
        setup: "Needs indexed documents.",
      },
      {
        id: "search",
        name: "Search & discovery",
        purpose: "Search business objects, documents and saved searches across the platform.",
        to: "/search",
        kind: "core",
        feature: "search",
      },
    ],
  },
  {
    id: "product",
    title: "Product and BOM Intelligence",
    modules: [
      {
        id: "ai-product",
        name: "Product & BOM intelligence",
        purpose: "Browse items and BOMs, compare revisions and see change impact.",
        to: "/ai/product",
        kind: "ai",
        data: "productItems",
        setup: "Needs product data to be available to the AI platform.",
      },
      {
        id: "pdm",
        name: "Product data management",
        purpose: "Manage parts, documents and product structures.",
        to: "/pdm",
        kind: "core",
        feature: "pdm",
      },
      {
        id: "bom",
        name: "Bill of materials",
        purpose: "Create and maintain BOMs and their revisions.",
        to: "/bom",
        kind: "core",
        feature: "bom",
      },
    ],
  },
  {
    id: "engineering",
    title: "Engineering and Digital Thread",
    modules: [
      {
        id: "digital-thread",
        name: "Digital thread",
        purpose: "Follow how requirements, parts and records connect.",
        to: "/digital-thread",
        kind: "core",
        feature: "digital_thread",
      },
      {
        id: "change",
        name: "Change management",
        purpose: "Run engineering change requests, orders and notices.",
        to: "/change",
        kind: "core",
        feature: "change_management",
      },
      {
        id: "requirements",
        name: "Requirements manager",
        purpose: "Capture requirements and trace them to design and verification.",
        to: "/requirements",
        kind: "core",
      },
      {
        id: "ai-graph",
        name: "Knowledge graph",
        purpose: "Explore entities, where-used and traceability found by the AI platform.",
        to: "/ai/graph",
        kind: "ai",
      },
    ],
  },
  {
    id: "mfgq",
    title: "Manufacturing and Quality Intelligence",
    modules: [
      {
        id: "ai-mfgq",
        name: "Manufacturing & quality intelligence",
        purpose: "Review plants, processes, quality issues and repeat nonconformances.",
        to: "/ai/manufacturing-quality",
        kind: "ai",
        data: "quality",
        setup: "Needs manufacturing and quality records to be available to the AI platform.",
      },
      {
        id: "mfgq",
        name: "Manufacturing & quality",
        purpose: "Work with manufacturing and quality records in the enterprise console.",
        to: "/manufacturing-quality",
        kind: "core",
      },
    ],
  },
  {
    id: "copilot",
    title: "AI Copilot and Agents",
    modules: [
      {
        id: "copilot",
        name: "Enterprise Copilot",
        purpose: "Ask questions and get cited answers; approve suggested actions.",
        to: "/ai/chat",
        kind: "ai",
        setup: "Answers are only grounded once a knowledge source has indexed documents.",
      },
      {
        id: "agents",
        name: "Agents",
        purpose: "Run governed agents, with human approval where required.",
        to: "/ai/agents",
        kind: "ai",
        setup: "An administrator publishes agents in Agent platform before users can run them.",
      },
    ],
  },
  {
    id: "predictive",
    title: "Predictive Intelligence",
    modules: [
      {
        id: "ai-predictive",
        name: "Predictive intelligence",
        purpose: "See predicted risks with explanations and recommendations.",
        to: "/ai/predictive",
        kind: "ai",
        data: "quality",
        setup: "Needs quality and product history to produce predictions.",
      },
      {
        id: "predictive",
        name: "Predictive intelligence (console)",
        purpose: "Predictive risk records in the enterprise console.",
        to: "/predictive-intelligence",
        kind: "core",
      },
    ],
  },
];

// -> { state: "available" | "unavailable", label, detail }
export function moduleAvailability(module, { features, aiReachable }) {
  if (module.kind === "ai") {
    return aiReachable
      ? { state: "available", label: "Available" }
      : { state: "unavailable", label: "AI service not reachable", detail: "Ask your platform administrator to check the AI service." };
  }
  if (module.feature && features && features[module.feature] === false) {
    return { state: "unavailable", label: "Not included", detail: "Not enabled in this environment's edition." };
  }
  return { state: "available", label: "Available" };
}

// -> "ready" | "needs-data" | "unknown" | null (null: the module has no data prerequisite)
export function moduleDataState(module, ai) {
  if (!module.data) return null;
  const count = ai?.reachable ? ai[module.data] : null;
  if (typeof count !== "number") return "unknown";
  return count >= 1 ? "ready" : "needs-data";
}
