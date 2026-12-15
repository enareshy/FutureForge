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
every 10th item using 8 later items, a **deep structure** (12 levels; 40 nodes per level in `quick` and `audit`, each node used by three nodes of the
next level, so a 10-level where-used climb widens to whole levels of 40 and returns about 400 lines), a **common part** used by 1,000 (`quick`)
or 2,000 (`audit`) assemblies (the wide where-used: a screw used everywhere) and a **big assembly with a 5,000-line BOM**. "Rows" counts records, outbox events, relations and BOM lines.

The loader writes with `INSERT ... SELECT FROM unnest(arrays)` in batches of 5,000, straight into the core tables. It does not go through
the services (those are what the load test measures). A customer that already has records is refused, so a profile always means one exact
size. Deterministic: the same profile loads the same rows.

## What is measured

Three passes. Per customer through the real services, as the **database owner** and again as a plain **application role with
row-level security on** (the tenant is set per request as in production); and **through HTTP**: the real application is started over the
same database as the application role with the wall on, the seeded administrator signs in, and one customer (`lt-a`, loaded into the seeded
`helix` organisation) is read through `/api/v1/records` (item screen, search, where-used, BOM). Sign-in, permission checks, JSON and the
fairness limiter are in the HTTP figures; the limiter stays ON and only its allowances are raised (`HELIX_API_RATE_PER_IP_PER_MINUTE`,
`HELIX_TENANT_RATE_PER_MINUTE`), because one test client would otherwise be refused after 300 calls a minute. Every 429 is counted; a run
with a refused or failed call has an extra failing row. A target is judged on the **worse** of the service pass and the HTTP pass, and the
report shows both. The HTTP pass also reads another customer's item number and expects 404 (the wall holds over HTTP).

| Target | What is timed | Limit |
| --- | --- | --- |
| Item screen | `findByNumber`, `listRevisions`, `related` out and in, `bomLines`, 1-level where-used, the record's events, one after the other (random items and assemblies) | p95 under 1 s |
| Search | four to five statements: number prefix, name contains, type + state, and a customer's ext field (`b_brand`, `b_cost_centre`, `a_tolerance_class`); the statements are owned by `server/services/records/search.ts`, the same code the API runs | each p95 under 1 s |
| 10-level where-used | `whereUsedTree(..., maxDepth 10)` from the leaf of the wide deep structure, from the common part (and from random items); the worse of the first two counts | p95 under 2 s |
| 5,000-line BOM | `bomLines` of the big assembly (and `usesOfBom`) | p95 under 3 s |
| Bulk loader | rows written per minute by the loader, over the whole profile | at least 50,000 rows/min |

Every SQL statement the services send is captured. The report lists the slowest by p95 with an `EXPLAIN (ANALYZE, BUFFERS)` plan.

## Index proposals

For each search that filters on a customer's ext field, the report proposes a **partial expression index**
(`CREATE INDEX records_ext_<key> ON records (tenant_id, (ext->>'<key>')) WHERE ext->>'<key>' IS NOT NULL`). It leads with `tenant_id`
like every index of the model and holds only rows that carry the field, so only customers that define the field pay for it on write.
A first form, `... ((ext->>'key')) WHERE tenant_id = n`, was built and measured on the audit data and **the planner did not use it**
(it has no statistics for the expression: 54 ms before, 47 ms after); the form above takes the same search from 54 ms to 0.3 ms. At most
the customer's **index limit** (an operator-edited number: its size class's row, or its own plan number, see `docs/REGISTRY.md`),
slowest search first. Each profile customer names its size class key (none = the default class); the loader stores it and the report reads the
limits from the database, so nothing is fixed in the tool. Each proposal is **tested**: the index is built, the search repeated, and the index dropped again, so the database ends as
it began. Only proposals that measurably help (p95 down by at least 30%) are recommended; the others are listed as tested and not
worth adding at that size. Slow searches no expression index can fix (a `%text%` search over `name`) get a separate suggestion
(a trigram index), which is not counted against the limit and is not measured.

## Limits of these numbers

One machine, the load generator beside a local PostgreSQL 16 test instance, single connection pool of 5: they show shape and
defects, not cell capacity (see `docs/LOAD_AND_FAILOVER_TEST.md` for the HTTP load tool). One client at a time: concurrency and a network
between the client and the server are not in these figures, and the HTTP pass covers one customer. The where-used structures are wide
(40 nodes per level, 2,000 users of one part) but they are still synthetic; a real structure with far more than about 400 distinct
assemblies inside ten levels, or a part used by tens of thousands, is not covered and its result is not known. Row-level security is in
the second and third pass.
