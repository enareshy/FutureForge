# Tenant control plane (SaaS only)

The control plane is a small service that knows **which customer lives in which cell**, **which modules each customer bought**,
and **how much they use**. It is for the SaaS offering only: cells never depend on it (an on-prem or dedicated install runs
without it), and it holds no customer business data and no customer user credentials.

Code: `control-plane/` (same image as the API: `node control-plane/index.js`). Tests: `server/tests/control-plane.test.js`.

## What it does

| Job | How |
|---|---|
| **Cell catalogue** | cells have a kind (`shared`, `dedicated`), region, placement (`shared-account`, `dedicated-account`), API URL, capacity, status (`active`, `draining`, `offline`) |
| **Placement** | a new customer goes to the active shared cell with the lowest load (`tenants / capacity`), or to an empty dedicated cell; an explicit `cell` is honoured when allowed. Done under a lock, so two sign-ups cannot overfill a cell (`placement.js`) |
| **Provisioning** | creates the customer in the cell through the cell's own API (`POST /api/tenants`) and records the cell's tenant id. Idempotent: it finds the customer first, so a retry never duplicates |
| **Entitlements** | the control plane is the source for module licences; each change is pushed to the cell's licence API (`PUT /api/v1/deployment/tenants/:id/modules/:code`) and marked `synced`, or `failed` with a retry pending |
| **Suspend / resume** | applied in the cell first; the catalogue never claims a state the cell did not accept (502 otherwise) |
| **Routing** | `GET /v1/route/:slug` (public, rate limited) answers with the cell's API URL and region only; 404 for unknown, 403 for suspended, 503 while provisioning, failed or the cell offline |
| **Usage** | pulls each live customer's per-module usage from its cell (today and yesterday), stores it per day, reports counters summed and gauges latest |
| **Retry pass** | `reconcile()` every `CONTROL_PLANE_RECONCILE_SECONDS` (default 300): finishes provisioning that failed, pushes entitlements the cell lacks, pulls usage. A cell that is down never leaves a customer stuck |
| **History** | every change is an event (`/v1/admin/tenants/:slug/events`) |

## How it talks to a cell

As a **platform-administrator service account** of that cell (create it in the cell with the roles for tenants and deployment
features, and **no MFA**: it logs in with a password through `/api/auth/login` and re-logs in when the session expires). The
credentials are in the control plane's secret, never in the catalogue:

```
CONTROL_PLANE_CELL_CREDENTIALS = {"mumbai-shared-1": {"username": "...", "password": "..."}}   (or ..._FILE)
```

The cell stays the authority for its own tenants and licences. A licence the control plane never set is not touched by it.

## Configuration

| Variable | Meaning |
|---|---|
| `CONTROL_PLANE_DATABASE_URL` (or `PG*`) | its own Postgres database; the schema is created on start (`control-plane/schema.sql`, idempotent) |
| `CONTROL_PLANE_ADMIN_TOKEN` | bearer token for `/v1/admin/*`. **Without it the admin API answers 503** |
| `CONTROL_PLANE_CELL_CREDENTIALS` / `_FILE` | service-account login per cell code |
| `CONTROL_PLANE_RECONCILE_SECONDS` | retry pass interval, `0` = off |
| `PORT` | default 3100 |

## Admin API (`Authorization: Bearer <CONTROL_PLANE_ADMIN_TOKEN>`)

```
GET/POST  /v1/admin/cells                      PUT /v1/admin/cells/:code/status {status}
GET/POST  /v1/admin/tenants                    POST body: {slug, name, plan?, kind?: shared|dedicated, cell?, modules?: [{module_code, enabled?, source?, valid_from?, valid_to?}]}
GET       /v1/admin/tenants/:slug              with cell and entitlements (and their sync state)
POST      /v1/admin/tenants/:slug/provision | suspend | resume
PUT/DELETE /v1/admin/tenants/:slug/modules/:code
GET       /v1/admin/tenants/:slug/usage?from&to      POST .../usage/pull
GET       /v1/admin/tenants/:slug/events        POST /v1/admin/reconcile
```

## Moving a customer to another cell

The data itself moves with the backup tool (restore the customer's backup into the target cell); the catalogue records the cut-over:

1. `POST /v1/admin/tenants/:slug/move {"cell": "<code>", "note": "..."}`: the target must be active and have room (the placement rules). The customer is
   suspended in its current cell, so there are no writes while the data moves, and marked `moving`; routing answers 503. One move at a time.
2. The operator restores the backup into the target cell.
3. `POST .../move/complete {"cell_tenant_id": <id in the target cell>}` (the id is optional, and refused if it differs from what the target says): the
   target cell must know the customer; the catalogue switches to it, resumes the customer there and pushes the entitlements again. The old copy stays
   **suspended** in the source cell until an operator removes it.
4. Or `POST .../move/cancel`: the customer is resumed in its own cell and the move is closed.

`GET .../moves` lists the moves; every step is in the customer's events. A cell that will not accept the suspension leaves the customer as it was.

## Not done yet

- Removing the old copy after a move is manual. The data move itself is the backup tool's job and is not driven from here.
- **Sign-up, billing and invoicing**: usage is recorded, not priced. No self-service portal and no console screen for operators (API only).
- **Customer hostnames and DNS**: routing answers by slug; mapping `customer.example.com` to a slug, and the web app calling `/v1/route/:slug` before login, are not wired.
- **Deploying the service**: it runs from the same image, but there is no Kubernetes manifest or Terraform for it yet (it is not part of a cell; it needs its own small database and high availability of its own).
- **Admin authentication** is one shared bearer token. Per-operator identity and audit of who did what is a follow-up.
- Cell service-account creation is manual; bootstrapping it from the cell Terraform is not done.
- Tested against a real cell API in-process (`control-plane-cell.test.js`) and against a scripted cell, not against a deployed cell with its network, TLS and a service account created as an operator would.
