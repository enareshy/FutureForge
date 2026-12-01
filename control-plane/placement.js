// Which cell does a new customer go to? Pure, so the rule is easy to test and to change.
//
//   shared     the active shared cell with the most room (lowest load ratio); never one that is full, draining or offline.
//   dedicated  an active dedicated cell with no customer yet (one customer per dedicated cell).
//   An explicit cell code is honoured when it is allowed for the kind and has room.
export class PlacementError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** cells: [{ id, code, kind, status, capacity_tenants, tenants }] where `tenants` is the number already placed there. */
export function chooseCell(cells, { kind = "shared", cell: wanted = null } = {}) {
  if (!["shared", "dedicated"].includes(kind)) throw new PlacementError(`Unknown cell kind '${kind}'`, "bad_kind");
  const usable = (c) => c.status === "active" && c.kind === kind && Number(c.tenants) < (kind === "dedicated" ? 1 : Number(c.capacity_tenants));
  if (wanted) {
    const c = cells.find((x) => x.code === wanted);
    if (!c) throw new PlacementError(`No cell '${wanted}'`, "no_such_cell");
    if (!usable(c)) throw new PlacementError(`Cell '${wanted}' cannot take this customer (kind, status or capacity)`, "cell_unavailable");
    return c;
  }
  const candidates = cells.filter(usable);
  if (!candidates.length) throw new PlacementError(`No ${kind} cell has room`, "no_capacity");
  const load = (c) => Number(c.tenants) / Number(c.capacity_tenants);
  return [...candidates].sort((a, b) => load(a) - load(b) || a.code.localeCompare(b.code))[0];
}
