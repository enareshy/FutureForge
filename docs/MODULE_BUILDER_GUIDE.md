# Module builder guide

How to add a product module (for example MES core) so it plugs into licensing, usage metering, department access and the
digital thread without touching platform code.

## 1. Generate the skeleton

```
node scripts/new-module.js mes_core "MES core" "Factory, process plans, work orders and scheduling"
```

`mes_core` is the module code. It is also the deployment feature code, so the manifest, the entitlement catalogue and the
customer licence all use one name. Use `--dry-run` to see what would change.

The generator creates:

| File | What it is |
|---|---|
| `server/services/mes-core/constants.js` | Permission resources, event types, search types (no imports) |
| `server/services/mes-core/router-mes-core.js` | Router with a health route, using the department-aware guard |
| `server/modules/manifests/mes_core.js` | The manifest: what the module owns. `licensing: "licensed"` |
| `server/tests/mes-core-module.test.js` | The standard module contract test |

and registers the module at the `scaffold:` markers: manifest list, feature catalogue (category "modules", Enterprise edition),
the enforced-entitlement list, and the API mount in `server/app.js` (`/api/mes-core` and `/api/v1/mes-core`). It refuses to
run twice for the same module or when a marker is missing.

## 2. What you get without writing anything

- **Licensing.** The mount runs behind: authentication, usage metering, the customer's module licence, then the installation
  entitlement. A licensed module is closed to every customer until a platform administrator opens it:
  `PUT /api/v1/deployment/tenants/:tenantId/modules/mes_core` (`enabled`, `valid_from`, `valid_to`, `source`).
- **Metering.** Successful calls are counted per customer, module and day. Read it with
  `GET /api/v1/deployment/tenants/:tenantId/usage`; take a records/storage snapshot with `POST .../usage/snapshot`.
- **Permission resources.** Every resource listed in the manifest is created at boot with the standard actions
  (`ensureModuleResources`). You do not edit the seed. Grant them to roles as usual; nothing is granted automatically.
- **Contract test.** `runModuleContract` checks licensing, access refusal, metering and switching the licence off.

## 3. What you add

1. **Tables.** Add them to `server/schema.sql` (and indexes to `schema-indexes.sql`), bump `SCHEMA_VERSION` in `server/db.js`.
   Every table that holds customer data needs a `tenant_id` column; the tenant wall covers those automatically.
2. **Records and department access.** For each record type: add it to `permissionResources`/`accessObjectTypes` in the manifest,
   register it in `server/services/access-control/registry.js` (`registerObjectType`, and `registerSearchType` if it is indexed),
   and follow the recipe in `docs/ACCESS_MANAGEMENT.md` (owner organization on create, list filter, record guard).
3. **Events.** Put the codes in `<MODULE>_EVENT_TYPES`, register them with the event framework, list the ones the AI platform
   should receive in `aiSyncTypes`.
4. **Search, numbering, workflow.** List the codes in the manifest fields `searchTypes`, `numberingTypes`, `workflowHooks`.
5. **Digital thread.** Add a provider (see `server/services/thread/provider-pdm.js`) so records appear as nodes. Nodes of types
   registered in the access registry are then shown only to people who could open the record.
6. **Web.** Add the page and a menu entry in `web/src/App.jsx` with `feature: "<module code>"`: the menu then hides it from a customer whose licence excludes the module (`/api/auth/me` returns the customer's features). The manifest `navigation` entries describe the same entries.
   Usage metering counts the module's protected record types (`accessObjectTypes`) and any tables listed in the manifest field `recordTables` (each with a `tenant_id`); list the module's own tables there so its records show in the usage figures.
   To give the Copilot tools for the module, name the module for each tool in `_TOOL_MODULE` (`ai-platform/.../enterprise_tools.py`): the tool is then offered only to customers who have it.
7. **Tests.** Keep the contract test; add cases for your own rules. Server tests need the throwaway Postgres
   (see the repository notes) or run in CI.

## 4. Checklist before merging

- [ ] Contract test passes; manifest test passes (`server/tests/module-manifest.test.js` checks the manifest against the registries).
- [ ] Every record type is registered for access control and has a department test.
- [ ] Every table has `tenant_id`; schema version bumped.
- [ ] No MES-specific code outside the module folder except the registrations above.
- [ ] The module's parity rows in `docs/MES_PARITY_CHECKLIST.md` are updated, if it is an MES module.
