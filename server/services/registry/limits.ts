// Limits and warnings of the registry (data model phase 1, step 9 follow-up). See docs/REGISTRY.md.
//
// An attribute flagged `heavy` is a candidate for an expression index on `records.ext`. Every such index slows every write of that
// customer's records, so the number is limited per customer: by default from the customer's size class, or by an own number an
// operator sets for one customer (a plan). Going over is a WARNING, shown on validate and publish and recorded with the version;
// it never stops a publish. Only TypeScript syntax Node can strip; see server/migrations/runner.ts.
export const SIZE_CLASSES = ["S", "M", "L", "XL"] as const;
export type SizeClass = (typeof SIZE_CLASSES)[number];

/** The default number of expression indexes per customer, by size class (a larger customer gains more and can afford more). */
export const DEFAULT_INDEX_LIMITS: Record<SizeClass, number> = { S: 3, M: 5, L: 8, XL: 12 };

export interface IndexLimit {
  size_class: SizeClass;
  limit: number;
  source: "size_class" | "plan";
}

export const isSizeClass = (v: unknown): v is SizeClass => SIZE_CLASSES.includes(v as SizeClass);

/** The limit in force: the operator's own number if set, else the class default. */
export function effectiveIndexLimit(sizeClass: SizeClass, own: number | null | undefined): IndexLimit {
  if (own !== null && own !== undefined) return { size_class: sizeClass, limit: own, source: "plan" };
  return { size_class: sizeClass, limit: DEFAULT_INDEX_LIMITS[sizeClass], source: "size_class" };
}

export interface RegistryWarning {
  code: string;
  kind: string;
  key: string;
  message: string;
}

/** Warn when a customer flags more attributes `heavy` than its limit; one warning, naming every flagged key. */
export function indexLimitWarnings(heavyKeys: string[], limit: IndexLimit): RegistryWarning[] {
  if (heavyKeys.length <= limit.limit) return [];
  const keys = [...heavyKeys].sort();
  const why = limit.source === "plan" ? "this customer's plan" : `size class ${limit.size_class}`;
  return [
    {
      code: "INDEX_LIMIT_EXCEEDED",
      kind: "attribute",
      key: keys.join(", "),
      message: `${keys.length} fields are flagged heavy (candidates for an expression index) but the limit is ${limit.limit} (${why}); only ${limit.limit} will get an index, and the rest are searched without one. Remove the flag from fields that are not searched often, or ask the operator to raise the limit.`,
    },
  ];
}
