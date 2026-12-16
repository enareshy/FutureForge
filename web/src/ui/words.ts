// Plain words (D2): the one place where the app's everyday wording lives, so a new screen says "Customer orders" and never "demand
// lines", and says the same thing everywhere. A screen takes its words from here; `jargon` lists what must not reach a person.

/** Words a screen uses for its own furniture. */
export const WORDS = {
  home: "Home",
  missions: "My missions",
  missionsHint: "Things waiting for you to decide or do",
  alerts: "Alerts",
  alertsHint: "What needs your attention",
  allApps: "All apps",
  simpleMenu: "Simple menu",
  more: "More",
  signOut: "Sign out",
  loading: "Loading…",
  nothingWaiting: "Nothing is waiting for you.",
  couldNotLoad: "We could not load this. Try again in a moment.",
  lightTheme: "Light",
  darkTheme: "Dark",
  switchTheme: "Switch between light and dark",
  menu: "Menu",
  // quotes
  quotes: "Quotes",
  newQuote: "New quote",
  customer: "Customer",
  model: "Model",
  quantity: "Quantity",
  price: "Price",
  unitPrice: "Price each",
  total: "Total",
  margin: "Margin",
  deliveryDate: "Delivery date",
  whatSetsTheDate: "What sets this date",
  save: "Save",
  sendQuote: "Send quote",
  approve: "Approve",
  reject: "Reject",
  printQuote: "Print quote",
  markLost: "Mark as lost",
  needsSalesHead: "Needs the Sales head",
  details: "Details",
  // plan previews
  planPreviews: "Plan previews",
  planInputs: "Planning inputs",
  newPreview: "New preview",
  commitPlan: "Commit plan",
  onlyPlanningHead: "Only the planning head can commit",
  suggested: "Suggested",
  useSuggestion: "Use",
  compare: "Compare",
} as const;

/** What a short technical term is called to a person, and one line on what it means. */
export const GLOSSARY: Record<string, { say: string; means: string }> = {
  PO: { say: "Purchase order", means: "An order we have placed with a supplier." },
  ASN: { say: "Shipping notice", means: "A supplier telling us a delivery is on its way." },
  GRN: { say: "Delivery received", means: "Goods checked in at the dock." },
  MRP: { say: "Plan", means: "Works out what to make and buy, and when." },
  BOM: { say: "Bill of materials", means: "The list of parts a product is made from." },
  MBOM: { say: "Build list", means: "The parts as they are used on the shop floor." },
  WO: { say: "Production order", means: "A job to make a quantity of a product." },
  WIP: { say: "Work in progress", means: "Jobs that are started but not finished." },
  NCR: { say: "Quality issue", means: "Something that did not meet its requirement." },
  CAPA: { say: "Corrective action", means: "What we do so a problem does not come back." },
  ECO: { say: "Engineering change", means: "A change to a product's design." },
  OEE: { say: "Machine effectiveness", means: "How much of the time a machine makes good parts." },
  SKU: { say: "Item", means: "A part or product we keep." },
  RFQ: { say: "Price request", means: "Asking suppliers for a price." },
};

/** The shorthand a screen should not show as it is (lower case, matched as whole words). */
export const jargon: string[] = Object.keys(GLOSSARY).map((k) => k.toLowerCase());

/** `plain("PO")` is "Purchase order"; a word with no entry comes back as it is. */
export function plain(term: string): string {
  return GLOSSARY[term.toUpperCase()]?.say ?? term;
}

/** True when `text` contains one of the shorthands as a whole word. */
export function hasJargon(text: string): boolean {
  const words = text.toLowerCase().split(/[^a-z]+/);
  return jargon.some((j) => words.includes(j));
}

/** A count with its unit: `count(1, "order")` is "1 order", `count(3, "order")` is "3 orders". */
export function count(n: number, unit: string): string {
  return `${n.toLocaleString()} ${n === 1 ? unit : `${unit}s`}`;
}
