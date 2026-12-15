# Load test report: profile `audit`

Generated 2026-12-15T08:43:43.004Z. Basis for the verdicts: services as the application role with row-level security on (production-like); and through HTTP (sign-in, JSON, permission checks and the fairness limiter included), judged on the worse of the two.

## Data

| Customer | Items | Registry bundle |
| --- | ---: | --- |
| lt-a | 200,000 | customer-a |
| lt-b | 100,000 | customer-b |
| lt-c | 30,000 | core only |
| lt-d | 20,000 | core only |
| lt-e | 10,000 | core only |

Loaded 1,413,385 rows (records, outbox events, relations, BOM lines) in 169.2 s: **501,229 rows/min**.

## Speed targets

| Target | Limit | Measured (worst) | Services | HTTP | Verdict | Where |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| Item screen | under 1,000 ms (p95) | 98.4 | 53.7 | 98.4 | **met** | lt-a, 100 screens (HTTP) |
| Search (slowest query) | under 1,000 ms (p95) | 402.7 | 303.7 | 402.7 | **met** | lt-a: search.name_contains (HTTP) |
| 10-level where-used | under 2,000 ms (p95) | 174.1 | 174.1 | 165.2 | **met** | lt-d, part used by many assemblies |
| 5,000-line BOM | under 3,000 ms (p95) | 216.9 | 58.8 | 216.9 | **met** | lt-a, 5000 lines (HTTP) |
| Bulk loader | at least 50,000 rows/min | 501,229 | - | - | **met** | 1413385 rows in 169.2 s |

All targets met.

## Flows (p95 ms)

| Customer | item_screen | item_screen_assembly | search.number_prefix | search.name_contains | search.type_state | search.ext_tolerance | where_used_10_chain | where_used_10_wide | where_used_10_random | bom_read | bom_uses | search.ext_brand | search.ext_cost_centre |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lt-a | 50.6 | 35.5 | 120.2 | 303.7 | 114.1 | 4.5 | 13.6 | 113.4 | 5.1 | 51.6 | 46.9 | - | - |
| lt-b | 26.2 | 25.3 | 121.3 | 127.7 | 96.3 | - | 15.3 | 84.5 | 4.3 | 58.8 | 47.6 | 121.4 | 11 |
| lt-c | 25 | 40.1 | 28 | 64.3 | 55.7 | - | 12.9 | 104.2 | 4.2 | 42.6 | 44.4 | - | - |
| lt-d | 28 | 29.9 | 34 | 50.5 | 26.1 | - | 7.9 | 174.1 | 4.8 | 38.1 | 48.9 | - | - |
| lt-e | 35.7 | 53.7 | 14.7 | 29.8 | 9.9 | - | 8.4 | 78.1 | 8.4 | 43.4 | 65.3 | - | - |

## Through HTTP (p95 ms, response size KB)

Signed in as the seeded administrator; 0 calls refused by the limiter, 0 failed. Another customer's item over HTTP answered 404 (404 means the wall holds).

| Customer | item_screen | item_screen_assembly | search.number_prefix | search.name_contains | search.type_state | search.ext_tolerance | where_used_10_chain | where_used_10_wide | bom_read |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lt-a | 98.4 (3.9) | 91.8 (3.7) | 207.7 (6.3) | 402.7 (1.5) | 180.4 (4.9) | 113.3 (4.7) | 81.2 (48.1) | 165.2 (434.4) | 216.9 (774.3) |

## Slowest queries

1. p95 **189.7 ms**, p50 45.7 ms, max 576.7 ms, 1000 calls

   ```sql
   SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND name ILIKE $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Parallel Seq Scan on records_p0 records  (cost=0.00..12863.06 rows=8 width=55) (actual time=144.083..144.084 rows=0 loops=3)

2. p95 **108.2 ms**, p50 75.7 ms, max 190.7 ms, 200 calls

   ```sql
   SELECT id, number, name FROM records WHERE tenant_id = $1 AND ext->>'b_brand' = $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Index Scan using records_p0_tenant_id_number_revision_key on records_p0 records  (cost=0.42..25505.07 rows=501 width=47) (actual time=0.476..70.386 rows=50 loops=1)

3. p95 **95.6 ms**, p50 19.4 ms, max 217.4 ms, 1000 calls

   ```sql
   SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND number LIKE $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Bitmap Heap Scan on records_p0 records  (cost=1120.29..13478.03 rows=10 width=55) (actual time=10.610..31.847 rows=100 loops=1); ->  Bitmap Index Scan on records_p0_tenant_id_state_category_idx  (cost=0.00..1120.29 rows=100249 width=0) (actual time=5.467..5.467 rows=100483 loops=1)

4. p95 **84.2 ms**, p50 18.7 ms, max 180.6 ms, 1000 calls

   ```sql
   SELECT id, number, name FROM records WHERE tenant_id = $1 AND type_key = $2 AND state_category = 'released' ORDER BY updated_at DESC LIMIT 50
   ```

   Plan: ->  Parallel Bitmap Heap Scan on records_p0 records  (cost=1241.50..12751.10 rows=23304 width=55) (actual time=2.449..41.527 rows=29984 loops=3); ->  Bitmap Index Scan on records_p0_tenant_id_state_category_idx  (cost=0.00..1227.52 rows=89910 width=0) (actual time=5.633..5.633 rows=89951 loops=1)

5. p95 **74.2 ms**, p50 3.1 ms, max 499.7 ms, 4020 calls

   ```sql
   WITH RECURSIVE up(node, depth) AS ( SELECT $2::text, 1 UNION SELECT l.parent_key, up.depth + 1 FROM up JOIN record_bom_lines l ON l.tenant_id = $1 AND l.child_key = up.node AND ($4::text IS NULL OR l.child_type = $4) AND l.line_status <> 'OBSOLETE' AND l.parent_key IS NOT NULL AND l.parent_key <> '' WHERE up.depth < $3 ), best AS (SELECT node, min(depth) AS depth FROM up GROUP BY node) SELECT best.depth, l.id AS line_id, l.legacy_line_id, l.bom_id, l.parent_key, l.child_key, l.position FROM best JOIN record_bom_lines l ON l.tenant_id = $1 AND l.child_key = best.node AND ($4::text IS NULL OR l.child_type = $4) AND l.line_status <> 'OBSOLETE' ORDER BY best.depth, l.bom_id, l.position, l.id
   ```

   Plan: ->  Index Scan using record_bom_lines_child_key_idx on record_bom_lines l_1  (cost=0.42..8.45 rows=1 width=25) (actual time=0.011..0.011 rows=1 loops=2186); ->  Index Scan using record_bom_lines_child_key_idx on record_bom_lines l  (cost=0.42..8.44 rows=1 width=69) (actual time=0.008..0.008 rows=1 loops=2002)

6. p95 **46.9 ms**, p50 25.6 ms, max 115.6 ms, 500 calls

   ```sql
   SELECT id AS line_id, legacy_line_id, parent_key, child_key, quantity, uom, find_number, position, line_status FROM record_bom_lines WHERE tenant_id = $1 AND bom_id = $2 ORDER BY position, id
   ```

   Plan: ->  Index Scan using record_bom_lines_bom_idx on record_bom_lines  (cost=0.42..4064.96 rows=2649 width=72) (actual time=0.035..2.848 rows=5000 loops=1)

7. p95 **29.9 ms**, p50 2.1 ms, max 177.7 ms, 2500 calls

   ```sql
   SELECT id, child_id, quantity, uom, find_number, position FROM record_bom_lines WHERE tenant_id = $1 AND parent_id = $2 ORDER BY position, id
   ```

   Plan: ->  Index Scan using record_bom_lines_parent_idx on record_bom_lines  (cost=0.42..13.75 rows=4 width=48) (actual time=0.069..0.070 rows=0 loops=1)

8. p95 **8.9 ms**, p50 2.6 ms, max 13.2 ms, 200 calls

   ```sql
   SELECT id, number, name FROM records WHERE tenant_id = $1 AND ext->>'b_cost_centre' = $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Index Scan using records_p0_tenant_id_number_revision_key on records_p0 records  (cost=0.42..25505.07 rows=501 width=47) (actual time=0.026..0.097 rows=50 loops=1)

## Proposed expression indexes (limit 5 per customer)

- **lt-b** `b_brand` (search.ext_brand, 1 of 5): p95 66.2 ms -> 3.1 ms, build 324 ms
  ```sql
  CREATE INDEX records_ext_b_brand ON records (tenant_id, (ext->>'b_brand')) WHERE ext->>'b_brand' IS NOT NULL;
  ```

Tested and not worth adding at this size (measured before and after, then dropped):

- lt-a `a_tolerance_class` (search.ext_tolerance): p95 3.9 ms -> 5.1 ms
- lt-b `b_cost_centre` (search.ext_cost_centre): p95 11.2 ms -> 57.8 ms

Other suggestions (not expression indexes, so not counted against the per-customer limit; not measured here):

- search.name_contains scans every row of the partition (an ILIKE '%text%' cannot use a btree). A trigram index serves it for all customers at once; it needs the pg_trgm extension.
  ```sql
  CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE INDEX records_name_trgm ON records USING gin (name gin_trgm_ops);
  ```

Each proposal leads with tenant_id and holds only rows that carry the field, so only customers that define it pay on write; in practice only attributes the registry marks `heavy` should get one. The indexes were built, measured and dropped; the database is as it was.
