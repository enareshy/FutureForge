# Customer A and B pilot (data model phase 1, step 8)

The worked example is **registry data**, not code: `server/services/registry/examples/customer-a.json` and `customer-b.json`,
loaded through the same sandbox -> publish path a customer admin uses (`registry.loadBundle`).

| | Customer A (machinery) | Customer B (consumer goods) |
| --- | --- | --- |
| Core `item` is called | **Part** (overlay `a_item_names`, `type_label`) | **Product** (overlay `b_item_names`) |
| Fields added in `ext` | material grade (required, value list), tolerance class | cost centre (value list), brand |
| Core field | description renamed "Remarks" | description **hidden** |
| Lifecycle | `a_part_flow`: sketched, peer-checked, cleared for use, replaced by newer, scrapped | `b_item_flow`: work in progress, on QA hold, in service, phased out, retired |
| Categories | in_work, in_review, **released**, superseded, obsolete | the same five |
| Numbering | core part numbering | own `B{seq:5}` |
| PDM module | on | off (read-only once switched off) |

- `type_label` is a new optional key of an overlay: what the customer calls the target type (or, through inheritance, its
  descendants). `registry.effectiveType(...).label` returns it; without one the label is the type's definition name.
- A **hidden** field is a display setting. The value stays in `ext`, is returned by reads, survives a save through the screen,
  and the core rules (required fields, unknown fields refused) still apply to it.
- Core logic reads the **category** of a state only: both customers' "Released" states are `released`.

## Core release upgrade

A core release is a migration that changes core rows. `pilot-customers.test.js` simulates one that adds an attribute
(`sustainability_class`) to core `item` and a state (`on_hold`) to the core `basic` lifecycle. Result:

- customers' names, hidden fields, lifecycles, published versions and stored data are unchanged (their rows are never touched);
- the new field reaches both customers by inheritance, visible, and takes data at once;
- an admin hides it with a sandbox overlay and publish (version 2); the data already saved stays; rollback shows it again;
- the new state exists in core `basic`; A's and B's own lifecycles do not gain it (they are theirs).

## Registry admin screen

Web: **Admin > Configuration > Types & lifecycles** (`/registry`, `RegistryAdminPage.jsx`). API: `/api/v1/registry`
(`router-registry.js`), permission resource `iam.registry.definitions` (platform and customer administrators).

- overview: live version, whether a sandbox is open, version history; the customer's types as users see them (label,
  lifecycle, fields with hidden/required flags);
- sandbox: open, discard; forms to rename a type, hide a field, add a text field; a JSON editor for any definition
  (lifecycles, value lists, types); list of the customer's own definitions with edit/remove;
- validate (lists problems), publish with notes (next version), roll back (the version the current one replaced);
- core, module and template definitions cannot be changed (403 `CORE_DEFINITION_PROTECTED`); the tenant is always the
  signed-in customer's.

Tests: `pilot-customers.test.js`, `registry-admin-api.test.js`, `web/src/pages/RegistryAdminPage.test.jsx`.
