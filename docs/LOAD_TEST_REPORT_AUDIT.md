# Load test report: profile `audit`

Generated 2026-12-15T08:02:28.030Z. Basis for the verdicts: application role with row-level security on (production-like).

## Data

| Customer | Items | Registry bundle |
| --- | ---: | --- |
| lt-a | 200,000 | customer-a |
| lt-b | 100,000 | customer-b |
| lt-c | 30,000 | core only |
| lt-d | 20,000 | core only |
| lt-e | 10,000 | core only |

Loaded 1,393,665 rows (records, outbox events, relations, BOM lines) in 164.9 s: **507,054 rows/min**.

## Speed targets

| Target | Limit | Measured | Verdict | Where |
| --- | ---: | ---: | --- | --- |
| Item screen | under 1,000 ms (p95) | 26.3 | **met** | lt-d, 100 screens |
| Search (slowest query) | under 1,000 ms (p95) | 180.5 | **met** | lt-a: search.name_contains |
| 10-level where-used | under 2,000 ms (p95) | 6.3 | **met** | lt-e, deep structure |
| 5,000-line BOM | under 3,000 ms (p95) | 40.5 | **met** | lt-c, 5000 lines |
| Bulk loader | at least 50,000 rows/min | 507,054 | **met** | 1393665 rows in 164.9 s |

All targets met.

## Flows (p95 ms)

| Customer | item_screen | item_screen_assembly | search.number_prefix | search.name_contains | search.type_state | search.ext_tolerance | where_used_10_chain | where_used_10_random | bom_read | bom_uses | search.ext_brand | search.ext_cost_centre |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lt-a | 24.6 | 19.1 | 123.4 | 180.5 | 92.3 | 3 | 3.4 | 4.1 | 37.7 | 39.4 | - | - |
| lt-b | 22.6 | 21.5 | 64.5 | 112 | 51.6 | - | 3.5 | 3.8 | 34.1 | 48.2 | 99.6 | 3.1 |
| lt-c | 24.2 | 20.7 | 24.7 | 60.9 | 19.2 | - | 4.3 | 4.8 | 40.5 | 35.3 | - | - |
| lt-d | 26.3 | 22.3 | 18.1 | 39.7 | 15.8 | - | 4 | 3.6 | 34.9 | 56.3 | - | - |
| lt-e | 24.1 | 20.6 | 11.7 | 18.5 | 13.3 | - | 6.3 | 7.9 | 33.3 | 50.5 | - | - |

## Slowest queries

1. p95 **123 ms**, p50 40.7 ms, max 238.5 ms, 1000 calls

   ```sql
   SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND name ILIKE $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Parallel Seq Scan on records_p0 records  (cost=0.00..8210.24 rows=8 width=55) (actual time=96.912..96.913 rows=0 loops=3)

2. p95 **88.8 ms**, p50 65.3 ms, max 113.3 ms, 200 calls

   ```sql
   SELECT id, number, name FROM records WHERE tenant_id = $1 AND ext->>'b_brand' = $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Index Scan using records_p2_tenant_id_number_revision_key on records_p2 records  (cost=0.42..12100.52 rows=500 width=46) (actual time=0.074..44.920 rows=50 loops=1)

3. p95 **64.6 ms**, p50 13.7 ms, max 323.3 ms, 1000 calls

   ```sql
   SELECT id, number, name, state_category FROM records WHERE tenant_id = $1 AND number LIKE $2 ORDER BY number LIMIT 50
   ```

   Plan: ->  Index Scan using records_p0_tenant_id_number_revision_key on records_p0 records  (cost=0.42..24073.87 rows=2021 width=55) (actual time=81.359..81.381 rows=50 loops=1)

4. p95 **63.8 ms**, p50 15.3 ms, max 112.3 ms, 1000 calls

   ```sql
   SELECT id, number, name FROM records WHERE tenant_id = $1 AND type_key = $2 AND state_category = 'released' ORDER BY updated_at DESC LIMIT 50
   ```

   Plan: ->  Parallel Seq Scan on records_p0 records  (cost=0.00..8418.61 rows=37297 width=55) (actual time=0.027..22.213 rows=29984 loops=3)

5. p95 **42.2 ms**, p50 22.8 ms, max 90.7 ms, 500 calls

   ```sql
   SELECT id AS line_id, legacy_line_id, parent_key, child_key, quantity, uom, find_number, position, line_status FROM record_bom_lines WHERE tenant_id = $1 AND bom_id = $2 ORDER BY position, id
   ```

   Plan: ->  Index Scan using record_bom_lines_bom_idx on record_bom_lines  (cost=0.42..2044.81 rows=1232 width=72) (actual time=0.034..2.368 rows=5000 loops=1)

6. p95 **22.8 ms**, p50 1.8 ms, max 54.9 ms, 2500 calls

   ```sql
   SELECT id, child_id, quantity, uom, find_number, position FROM record_bom_lines WHERE tenant_id = $1 AND parent_id = $2 ORDER BY position, id
   ```

   Plan: ->  Index Scan using record_bom_lines_parent_idx on record_bom_lines  (cost=0.42..417.11 rows=231 width=48) (actual time=0.023..1.777 rows=5000 loops=1)

7. p95 **4.3 ms**, p50 2.5 ms, max 27.4 ms, 3510 calls

   ```sql
   WITH RECURSIVE up(node, depth) AS ( SELECT $2::text, 1 UNION SELECT l.parent_key, up.depth + 1 FROM up JOIN record_bom_lines l ON l.tenant_id = $1 AND l.child_key = up.node AND ($4::text IS NULL OR l.child_type = $4) AND l.line_status <> 'OBSOLETE' AND l.parent_key IS NOT NULL AND l.parent_key <> '' WHERE up.depth < $3 ), best AS (SELECT node, min(depth) AS depth FROM up GROUP BY node) SELECT best.depth, l.id AS line_id, l.legacy_line_id, l.bom_id, l.parent_key, l.child_key, l.position FROM best JOIN record_bom_lines l ON l.tenant_id = $1 AND l.child_key = best.node AND ($4::text IS NULL OR l.child_type = $4) AND l.line_status <> 'OBSOLETE' ORDER BY best.depth, l.bom_id, l.position, l.id
   ```

   Plan: ->  Index Scan using record_bom_lines_child_key_idx on record_bom_lines l_1  (cost=0.42..8.45 rows=1 width=25) (never executed); ->  Index Scan using record_bom_lines_child_key_idx on record_bom_lines l  (cost=0.42..8.44 rows=1 width=69) (actual time=0.060..0.060 rows=0 loops=1)

8. p95 **3.4 ms**, p50 1.9 ms, max 27.7 ms, 2020 calls

   ```sql
   SELECT tenant_id, id, type_key, number, name, master_id, revision, revision_seq, lifecycle_key, state, state_category, ext, row_version, created_at, created_by, updated_at, updated_by FROM records WHERE tenant_id = $1 AND number = $2 ORDER BY revision_seq DESC LIMIT 1
   ```

   Plan: ->  Index Scan using records_p0_tenant_id_number_revision_key on records_p0 records  (cost=0.42..8.44 rows=1 width=237) (actual time=0.049..0.050 rows=1 loops=1)

## Proposed expression indexes (limit 5 per customer)

- **lt-b** `b_brand` (search.ext_brand, 1 of 5): p95 51.7 ms -> 2.6 ms, build 350 ms
  ```sql
  CREATE INDEX records_ext_b_brand ON records (tenant_id, (ext->>'b_brand')) WHERE ext->>'b_brand' IS NOT NULL;
  ```

Tested and not worth adding at this size (measured before and after, then dropped):

- lt-a `a_tolerance_class` (search.ext_tolerance): p95 2.2 ms -> 8.6 ms
- lt-b `b_cost_centre` (search.ext_cost_centre): p95 2.6 ms -> 42.3 ms

Each proposal leads with tenant_id and holds only rows that carry the field, so only customers that define it pay on write; in practice only attributes the registry marks `heavy` should get one. The indexes were built, measured and dropped; the database is as it was.
