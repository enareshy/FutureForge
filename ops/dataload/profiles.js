// Data model phase 1, step 9: test sizes, speed targets and limits for the synthetic data loader and the load test.
//
// ASSUMPTIONS (the repository holds no "audit" size table; change these numbers here and everything follows):
//   * the sizes of the `audit` profile are derived from docs/PLATFORM_SIZING_AND_ORCHESTRATION.md: one L customer, one M
//     customer and three S customers on one shared database, 360,000 items and 1.4 million rows in all (run it with --scale 3 for 4 million);
//   * MAX_EXPRESSION_INDEXES_PER_CUSTOMER bounds the expression indexes the report may propose for one customer.

/** The speed targets of step 9. */
export const SPEED_TARGETS = Object.freeze({
  item_screen_ms: 1000, // everything behind one item screen
  search_ms: 1000, // each search query
  where_used_10_ms: 2000, // 10-level where-used
  bom_5000_ms: 3000, // reading a 5,000-line BOM
  loader_rows_per_min: 50000, // bulk loader throughput
});

/** Expression indexes the report may propose per customer (each one costs write time on every save of that customer). */
export const MAX_EXPRESSION_INDEXES_PER_CUSTOMER = 5;

/** The database the load tests share. It sits in the helix_test_ namespace so the test-database guard accepts it. */
export const LOADTEST_DATABASE = "helix_test_loadtest";

// customers: bundle = registry example to load (a customer type and lifecycle); null = core `part` and the `basic` lifecycle.
// chain_depth: levels of the deep structure that the 10-level where-used climbs. big_bom_lines: lines in the big BOM.
export const PROFILES = Object.freeze({
  smoke: {
    description: "CI size: seconds",
    customers: [
      { code: "lt-a", bundle: "customer-a", items: 1500 },
      { code: "lt-b", bundle: "customer-b", items: 1000 },
    ],
    chain_depth: 12,
    chain_width: 3,
    big_bom_lines: 500,
    samples: 15,
  },
  quick: {
    description: "a laptop run of a few minutes",
    customers: [
      { code: "lt-a", bundle: "customer-a", items: 40000 },
      { code: "lt-b", bundle: "customer-b", items: 20000 },
      { code: "lt-c", bundle: null, items: 5000 },
    ],
    chain_depth: 12,
    chain_width: 3,
    big_bom_lines: 5000,
    samples: 50,
  },
  audit: {
    description: "the test sizes: one L, one M and three S customers on one database",
    customers: [
      { code: "lt-a", bundle: "customer-a", items: 200000 },
      { code: "lt-b", bundle: "customer-b", items: 100000 },
      { code: "lt-c", bundle: null, items: 30000 },
      { code: "lt-d", bundle: null, items: 20000 },
      { code: "lt-e", bundle: null, items: 10000 },
    ],
    chain_depth: 12,
    chain_width: 3,
    big_bom_lines: 5000,
    samples: 100,
  },
});

/** `scale` multiplies every customer's item count (the big BOM and the deep structure keep their size). */
export function profileNamed(name, scale = 1) {
  const p = PROFILES[name];
  if (!p) throw new Error(`unknown profile '${name}'; choose one of ${Object.keys(PROFILES).join(", ")}`);
  const factor = Number(scale);
  if (!(factor >= 1)) throw new Error("scale must be a number of at least 1");
  return { name, ...p, scale: factor, customers: p.customers.map((c) => ({ ...c, items: Math.round(c.items * factor) })) };
}

/** Rows a profile will write, computed the same way the loader counts them. */
export function expectedRows(profile) {
  let rows = 0;
  for (const c of profile.customers) rows += customerRowCounts(c, profile).total;
  return rows;
}

// ASSEMBLY_EVERY: every Nth item is an assembly; it uses CHILDREN_PER_ASSEMBLY later items. RELATIONS_PER_ITEM links per item.
export const ASSEMBLY_EVERY = 10;
export const CHILDREN_PER_ASSEMBLY = 8;
export const RELATIONS_PER_ITEM = 1;

export function customerRowCounts(customer, profile) {
  const chainNodes = profile.chain_depth * profile.chain_width;
  const records = customer.items + chainNodes + 2; // + the big assembly and its BOM record
  let assemblyLines = 0;
  // an assembly uses later items only, so the last ones have fewer than CHILDREN_PER_ASSEMBLY to choose from
  for (let i = ASSEMBLY_EVERY; i <= customer.items; i += ASSEMBLY_EVERY) assemblyLines += Math.min(CHILDREN_PER_ASSEMBLY, customer.items - i);
  const chainLines = (profile.chain_depth - 1) * profile.chain_width * (profile.chain_width > 1 ? 2 : 1);
  const bigLines = Math.min(profile.big_bom_lines, customer.items);
  const lines = assemblyLines + chainLines + bigLines;
  let relations = 0;
  for (let i = 1; i <= customer.items; i += 1) relations += Math.min(RELATIONS_PER_ITEM, customer.items - i);
  const outbox = records;
  return { records, relations, lines, outbox, total: records + relations + lines + outbox };
}
