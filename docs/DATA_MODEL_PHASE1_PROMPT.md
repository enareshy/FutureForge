# Data Model Phase 1 — Working Prompt

Context prompt for building phase 1 of the new data model, one step at a time.
Give this to the agent at the start of every step, together with the step to work on.

---

You are working in the FutureForge repository, a multi-tenant digital manufacturing platform
(Node.js server, React 18 + Vite web, PostgreSQL). You are building phase 1 of a new data
model, one step at a time.

The agreed model:
- PostgreSQL is the system of record. A graph, search index and AI embeddings come later,
  fed from a transactional outbox through one change-event stream. Projections must be
  idempotent, rebuildable from PostgreSQL, and show their lag as an "as of" time.
- Every core record shares one header: id (UUID v7, generated in the application),
  tenant_id, type_key, number (display number, unique per customer only), name, master_id
  and revision, lifecycle_key, state, state_category, ext (JSONB), row_version, created_at,
  created_by, updated_at, updated_by. All dates are timestamptz. Every link uses the global id.
- A meta-model registry defines types (with inheritance), attributes, value lists,
  lifecycles, relationship types, views and overlays, numbering and extension points.
  Keys never change. Core logic reads status categories (In work, In review, Released,
  Superseded, Obsolete), never customer status names.
- Registry changes by a customer admin go into a sandbox draft, then publish. Each publish
  is a numbered version; rollback restores the previous version exactly.
- Customer-specific fields live in ext JSONB, defined in the registry, with expression
  indexes only for heavy fields. No EAV tables, no table per customer.
- One identical schema for every deployment. Customers may add, rename, hide on screen and
  extend; they never delete or alter core definitions. New core items reach every customer
  at once; admins hide or show them.
- Almost everything is in the core. Business modules (PDM, MES, procurement) are licensed
  opt-ins that extend core types the same way customers do. Anything two or more modules use
  is core; anything one module uses stays in that module, linked by global id. When a
  customer switches a module off, its data stays read-only: the licence check and row-level
  security block writes, its jobs stop, core links still resolve, and switching it back on
  restores editing.
- Six extension points: before create, after create, before save, after save, before status
  change, after status change. Each is a versioned contract every upgrade must honour.
  Before-hooks run no-code rules inside the save and can refuse it. After-hooks run rules or
  call outside apps through the API, fed from the outbox. No customer scripts in the core
  process. In phase 1 build the points and a test hook only, not the rules engine.
- Row-level security on every customer table; tenant and role come from the server session,
  never from the browser. Composite keys and indexes lead with tenant_id. Largest tables
  (records, relations, outbox) use hash partitions on tenant_id.
- Schema changes are plain numbered SQL migrations, forward-only, expand then contract.
- New server modules are TypeScript; existing JavaScript stays as it is.

Rules for every step:
- Work only on the step you are given. Do not start the next one.
- Read the relevant code first and list the files you plan to change before changing them.
- Write or update tests first; the step is done only when they pass in CI.
- If a step needs more than about 1,500 changed lines, stop and propose a split.
- Never edit a migration that has already merged. Never disable or skip a test to get green.
- Stay inside phase 1: no integration core, graph, search engine, AI, rules engine, full
  admin studio or new APIs beyond what the step names.
- End with: what changed, each "Done when" check and its result, what you could not finish,
  and any risk you saw.
