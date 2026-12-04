# Custom properties

Customers add their own fields to existing records (parts, change requests, change orders, change notices). The platform team can add global fields that every customer gets.

| Who adds it | Scope | Who sees it |
|---|---|---|
| Platform team (platform admin, `scope: "global"`) | global | every customer |
| A customer's administrator (default) | customer | only that customer |

Rules (all tested in `server/tests/custom-properties.test.js`):
- A customer cannot see, change or reuse another customer's property. Two customers may use the same code for different fields.
- A customer cannot change a global property, and cannot reuse a global code.
- Values are stored per customer and read or written through the record's own access check (department, role, share), so a user who cannot open the record cannot see its properties.
- Types: text, number, date, boolean, list. Required properties must have a value. Unknown property codes are refused, not silently dropped.
- A property is switched off (not deleted) so the values already saved stay. The code, kind and type cannot change; list options can only be added.
- A property can be marked "show in lists"; `POST /api/v1/properties/:kind/columns` returns those values for many records at once.

API (`/api/v1/properties`): `GET /kinds`, `GET /definitions?kind=`, `POST /definitions`, `PUT /definitions/:id`, `GET|PUT /:kind/:ref`, `POST /:kind/columns`. Defining properties needs `iam.metadata` anywhere in the customer.

Screens: Administration > Configuration > Custom properties (define); a "Custom properties" panel on a part, a change request and a change order (fill in).

Adding a kind of record is one line in `KINDS` in `server/services/properties/index.js`.

List columns: the administrator marks default columns ("show in lists"); every user can add or remove property columns with the Columns button in the list tables of parts, change requests, orders and notices. The choice is remembered per user in the browser (`ff.columns.<kind>`).

Item picker: the affected-items form on a change order searches the product data by part number or name and fills the object type, id and label. Typing an id by hand still works for other kinds of object.

Not done yet: properties on other modules, search and filter by property, import and export of values, keeping a user's column choice on the server so it follows them to another browser. This is separate from the metadata engine (`/api/metadata`), which describes typed generic objects; this layer extends the existing business records.
