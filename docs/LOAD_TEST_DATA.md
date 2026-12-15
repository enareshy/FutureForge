# Test data and load tests (data model phase 1, step 9)

Folder: `ops/dataload/`. It fills the shared load-test database with synthetic data at the test sizes, runs the pilot flows against
it, and writes a report against the speed targets.

```
node ops/dataload/cli.js run   --profile quick      # reset the shared database, load, measure, write the report
node ops/dataload/cli.js run   --profile audit      # the test sizes (about 1.4 million rows)
node ops/dataload/cli.js reset                      # drop and recreate helix_test_loadtest
node ops/dataload/cli.js load  --profile audit      # only load
node ops/dataload/cli.js test  --profile audit      # only measure a loaded database
# --scale N multiplies every customer's item count
```

Connection from the usual `PG*` variables (the maintenance database is `postgres`). The **shared load-test database is
`helix_test_loadtest`**: it sits in the `helix_test_` namespace and the target must pass the same test-server identity check as the
test suite, so the tool cannot touch another database. The report is written to `docs/LOAD_TEST_REPORT_<PROFILE>.md` (and a JSON copy
under `data/loadtest/`, which is git-ignored).

## What is loaded

| Profile | Customers (items) | Rows | Use |
| --- | --- | ---: | --- |
| `smoke` | A 1,500, B 1,000 | about 11,000 | CI test (`server/tests/dataload.test.js`) |
| `quick` | A 40,000, B 20,000, C 5,000 | about 262,000 | a few minutes on a laptop |
| `audit` | A 200,000 (L), B 100,000 (M), C 30,000, D 20,000, E 10,000 (S) | about 1.4 million | the test sizes |

**The sizes are an assumption.** The repository holds no "audit" size table, so `audit` follows
`docs/PLATFORM_SIZING_AND_ORCHESTRATION.md` (one L, one M and three S customers on one database). Change `ops/dataload/profiles.js`
and everything follows; use `--scale` for more.

Per customer: items on the shared record header (A and B use their registry types `a_part` / `b_part`, their own lifecycles and
ext fields from the pilot examples; the others use core `part`), one outbox event per record, one relation per item, an assembly
every 10th item using 8 later items, a **deep structure** (12 levels x 3 nodes, each node used by two nodes of the next level, for the
10-level where-used) and a **big assembly with a 5,000-line BOM**. "Rows" counts records, outbox events, relations and BOM lines.

The loader writes with `INSERT ... SELECT FROM unnest(arrays)` in batches of 5,000, straight into the core tables. It does not go through
the services (those are what the load test measures). A customer that already has records is refused, so a profile always means one exact
size. Deterministic: the same profile loads the same rows.

## What is measured

Through the real services, per customer, as the **database owner** and again as a plain **application role with row-level security on**
(the tenant is set per request as in production). The verdicts use the second pass.

| Target | What is timed | Limit |
| --- | --- | --- |
| Item screen | `findByNumber`, `listRevisions`, `related` out and in, `bomLines`, 1-level where-used, the record's events, one after the other (random items and assemblies) | p95 under 1 s |
| Search | four to five statements: number prefix, name contains, type + state, and a customer's ext field (`b_brand`, `b_cost_centre`, `a_tolerance_class`); there is no records search service yet, so the statements are owned by the load test | each p95 under 1 s |
| 10-level where-used | `whereUsedTree(..., maxDepth 10)` from the leaf of the deep structure (and from random items) | p95 under 2 s |
| 5,000-line BOM | `bomLines` of the big assembly (and `usesOfBom`) | p95 under 3 s |
| Bulk loader | rows written per minute by the loader, over the whole profile | at least 50,000 rows/min |

Every SQL statement the services send is captured. The report lists the slowest by p95 with an `EXPLAIN (ANALYZE, BUFFERS)` plan.

## Index proposals

For each search that filters on a customer's ext field, the report proposes a **partial expression index**
(`CREATE INDEX records_ext_<key> ON records (tenant_id, (ext->>'<key>')) WHERE ext->>'<key>' IS NOT NULL`). It leads with `tenant_id`
like every index of the model and holds only rows that carry the field, so only customers that define the field pay for it on write.
A first form, `... ((ext->>'key')) WHERE tenant_id = n`, was built and measured on the audit data and **the planner did not use it**
(it has no statistics for the expression: 54 ms before, 47 ms after); the form above takes the same search from 54 ms to 0.3 ms. At most
`MAX_EXPRESSION_INDEXES_PER_CUSTOMER` (5, a number set in `profiles.js`; the repository defines no other limit) per customer, slowest
search first. Each proposal is **tested**: the index is built, the search repeated, and the index dropped again, so the database ends as
it began. Only proposals that measurably help (p95 down by at least 30%) are recommended; the others are listed as tested and not
worth adding at that size. Slow searches no expression index can fix (a `%text%` search over `name`) get a separate suggestion
(a trigram index), which is not counted against the limit and is not measured.

## Limits of these numbers

One machine, the load generator beside a local PostgreSQL 16 test instance, single connection pool of 5: they show shape and
defects, not cell capacity (see `docs/LOAD_AND_FAILOVER_TEST.md` for the HTTP-level tool). The services are called directly, not
through HTTP, so JSON, authentication and the fairness limiter are not in these figures. Row-level security is in the second pass.
