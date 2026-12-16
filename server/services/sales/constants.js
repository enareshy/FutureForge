// Sales quotes: resources, events and search types. Keep this file free of imports so manifests and tests can read it.
export const SOURCE_MODULE = "sales";

export const SALES_RESOURCES = Object.freeze({
  module: "iam.sales",
  overview: "iam.sales.overview",
  admin: "iam.sales.admin", // models, options, costs and rates a customer sets up
  quotes: "iam.sales.quotes", // building and sending quotes
  approval: "iam.sales.quote-approval", // the Sales head: approving over the value limit, rejecting
});

// { code, description } each. Event type codes are PascalCase; the payload's `event` is the dotted name other systems know (quote.won).
export const SALES_EVENT_TYPES = [
  { code: "QuoteSubmitted", description: "A quote was sent for approval or to the customer (quote.sent)." },
  { code: "QuoteWon", description: "A quote was approved and became customer orders (quote.won)." },
  { code: "QuoteRejected", description: "A quote was rejected (quote.rejected)." },
  { code: "QuoteLost", description: "A quote was lost to a competitor or withdrawn (quote.lost)." },
];

// { code, name, description } each. Also register the search type in access-control/registry.js for protected records.
export const SEARCH_OBJECT_TYPES = [];
