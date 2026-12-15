# Load test report: profile `audit`

Generated 2026-12-15T11:23:37.141Z. Basis for the verdicts: services as the application role with row-level security on (production-like); and through HTTP (sign-in, JSON, permission checks and the fairness limiter included), judged on the worse of the two.

## Data

| Customer | Items | Registry bundle |
| --- | ---: | --- |
| lt-a | 200,000 | customer-a |
| lt-b | 100,000 | customer-b |
| lt-c | 30,000 | core only |
| lt-d | 20,000 | core only |
| lt-e | 10,000 | core only |

Loaded 1,413,385 rows (records, outbox events, relations, BOM lines) in 449.1 s: **188,831 rows/min**.

## Speed targets

| Target | Limit | Measured (worst) | Services | HTTP | Verdict | Where |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| Item screen | under 1,000 ms (p95) | 168 | 168 | 77.7 | **met** | lt-d, 100 screens |
| Search (slowest query) | under 1,000 ms (p95) | 231.5 | 191.8 | 231.5 | **met** | lt-a: search.name_contains (HTTP) |
| 10-level where-used | under 2,000 ms (p95) | 417 | 417 | 144.6 | **met** | lt-d, part used by many assemblies |
| 5,000-line BOM | under 3,000 ms (p95) | 131.4 | 131.4 | 114.1 | **met** | lt-d, 5000 lines |
| Bulk loader | at least 50,000 rows/min | 188,831 | - | - | **met** | 1413385 rows in 449.1 s |

All targets met.

## Flows (p95 ms)

| Customer | item_screen | item_screen_assembly | search.number_prefix | search.name_contains | search.type_state | search.ext_tolerance | where_used_10_chain | where_used_10_wide | where_used_10_random | bom_read | bom_uses | search.ext_brand | search.ext_cost_centre |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lt-a | 17.8 | 21 | 94.3 | 191.8 | 98.7 | 2.5 | 10.3 | 60.8 | 4.2 | 65.7 | 37.2 | - | - |
| lt-b | 22.1 | 23.1 | 98.4 | 97 | 82 | - | 9.7 | 81.5 | 24.3 | 75.2 | 96 | 91.2 | 3.1 |
| lt-c | 64.7 | 41.3 | 72.6 | 119.4 | 34.8 | - | 6.3 | 99.4 | 6.8 | 71.3 | 72.7 | - | - |
| lt-d | 52.9 | 168 | 61.7 | 108 | 143.1 | - | 36.6 | 417 | 20.6 | 131.4 | 151.8 | - | - |
| lt-e | 110.5 | 167.2 | 42.7 | 60.4 | 98.5 | - | 32.2 | 199.4 | 28.9 | 88.5 | 290.6 | - | - |

## Through HTTP (p95 ms, response size KB)

Signed in as the seeded administrator; 0 calls refused by the limiter, 0 failed. Another customer's item over HTTP answered 404 (404 means the wall holds).

| Customer | item_screen | item_screen_assembly | search.number_prefix | search.name_contains | search.type_state | search.ext_tolerance | where_used_10_chain | where_used_10_wide | bom_read |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lt-a | 77 (3.9) | 77.7 (3.7) | 149.3 (6.3) | 231.5 (1.5) | 131.6 (4.9) | 59.6 (4.7) | 62.8 (48.1) | 144.6 (434.4) | 114.1 (774.3) |

## Slowest queries

1. p95 **143.8 ms**, p50 63.9 ms, max 256.3 ms, 1000 calls

   ```sql
   SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND name ILIKE $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Parallel Seq Scan on records_p0 records  (cost=0.00..12863.06 rows=8 width=56) (actual time=148.622..160.439 rows=0 loops=3)

2. p95 **97.9 ms**, p50 25.1 ms, max 428.3 ms, 500 calls

   ```sql
   SELECT id AS line_id, legacy_line_id, parent_key, child_key, quantity, uom, find_number, position, line_status FROM record_bom_lines WHERE tenant_id = $1 AND bom_id = $2 ORDER BY position, id
   ```

   Plan: ->  Index Scan using record_bom_lines_bom_idx on record_bom_lines  (cost=0.42..409.57 rows=229 width=72) (actual time=0.099..4.275 rows=5000 loops=1)

3. p95 **85.3 ms**, p50 54.9 ms, max 102.5 ms, 200 calls

   ```sql
   SELECT id, number, name FROM records WHERE tenant_id = $1 AND ext->>'b_brand' = $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Index Scan using records_p0_tenant_id_number_revision_key on records_p0 records  (cost=0.42..25586.88 rows=497 width=47) (actual time=0.853..65.773 rows=50 loops=1)

4. p95 **82.8 ms**, p50 30.7 ms, max 194.1 ms, 1000 calls

   ```sql
   SELECT id, number, name FROM records WHERE tenant_id = $1 AND type_key = $2 AND state_category = 'released' ORDER BY updated_at DESC LIMIT 50
   ```

   Plan: ->  Index Scan using records_p0_tenant_id_type_key_number_idx on records_p0 records  (cost=0.42..2370.68 rows=597 width=55) (actual time=0.054..12.717 rows=9025 loops=1)

5. p95 **72.3 ms**, p50 27.9 ms, max 140 ms, 1000 calls

   ```sql
   SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND number LIKE $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Bitmap Heap Scan on records_p0 records  (cost=1110.43..13456.43 rows=10 width=56) (actual time=7.285..32.102 rows=100 loops=1); ->  Bitmap Index Scan on records_p0_tenant_id_state_category_idx  (cost=0.00..1110.42 rows=99467 width=0) (actual time=4.915..4.915 rows=100483 loops=1)

6. p95 **68.5 ms**, p50 2.9 ms, max 529 ms, 4020 calls

   ```sql
   WITH RECURSIVE up(node, depth) AS ( SELECT $2::text, 1 UNION SELECT l.parent_key, up.depth + 1 FROM up JOIN record_bom_lines l ON l.tenant_id = $1 AND l.child_key = up.node AND ($4::text IS NULL OR l.child_type = $4) AND l.line_status <> 'OBSOLETE' AND l.parent_key IS NOT NULL AND l.parent_key <> '' WHERE up.depth < $3 ), best AS (SELECT node, min(depth) AS depth FROM up GROUP BY node) SELECT best.depth, l.id AS line_id, l.legacy_line_id, l.bom_id, l.parent_key, l.child_key, l.position FROM best JOIN record_bom_lines l ON l.tenant_id = $1 AND l.child_key = best.node AND ($4::text IS NULL OR l.child_type = $4) AND l.line_status <> 'OBSOLETE' ORDER BY best.depth, l.bom_id, l.position, l.id
   ```

   Plan: ->  Index Scan using record_bom_lines_child_key_idx on record_bom_lines l_1  (cost=0.42..8.45 rows=1 width=25) (actual time=0.011..0.012 rows=1 loops=5229); ->  Index Scan using record_bom_lines_child_key_idx on record_bom_lines l  (cost=0.42..8.44 rows=1 width=69) (actual time=0.009..0.010 rows=2 loops=2002)

7. p95 **38.7 ms**, p50 2.1 ms, max 192.1 ms, 2500 calls

   ```sql
   SELECT id, child_id, quantity, uom, find_number, position FROM record_bom_lines WHERE tenant_id = $1 AND parent_id = $2 ORDER BY position, id
   ```

   Plan: ->  Index Scan using record_bom_lines_parent_idx on record_bom_lines  (cost=0.42..4027.98 rows=2578 width=48) (actual time=0.031..1.757 rows=5000 loops=1)

8. p95 **9.1 ms**, p50 2.1 ms, max 165.4 ms, 2020 calls

   ```sql
   SELECT tenant_id, id, type_key, number, name, master_id, revision, revision_seq, lifecycle_key, state, state_category, ext, row_version, created_at, created_by, updated_at, updated_by FROM records WHERE tenant_id = $1 AND number = $2 ORDER BY revision_seq DESC LIMIT 1
   ```

   Plan: ->  Index Scan using records_p0_tenant_id_number_revision_key on records_p0 records  (cost=0.42..8.44 rows=1 width=233) (actual time=0.037..0.038 rows=1 loops=1)

## Proposed expression indexes (limit by size class: S 3, M 5, L 8, XL 12)

Limits in force: lt-a L = 8, lt-b M = 5, lt-c S = 3, lt-d S = 3, lt-e S = 3.

- **lt-b** `b_brand` (search.ext_brand, 1 of 5): p95 57.1 ms -> 2.8 ms, build 290 ms
  ```sql
  CREATE INDEX records_ext_b_brand ON records (tenant_id, (ext->>'b_brand')) WHERE ext->>'b_brand' IS NOT NULL;
  ```

Tested and not worth adding at this size (measured before and after, then dropped):

- lt-a `a_tolerance_class` (search.ext_tolerance): p95 3.3 ms -> 2.9 ms
- lt-b `b_cost_centre` (search.ext_cost_centre): p95 2.2 ms -> 44.1 ms

Each proposal leads with tenant_id and holds only rows that carry the field, so only customers that define it pay on write; in practice only attributes the registry marks `heavy` should get one. The indexes were built, measured and dropped; the database is as it was.
