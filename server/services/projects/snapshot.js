// The AI platform's view of a project: an allowlist (who the customer is, what the contract is, where it stands), never its costs, margin or people.
const day = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

export async function projectSnapshot(_db, row) {
  return {
    id: Number(row.id),
    organization_id: row.organization_id ?? null,
    number: row.number,
    name: row.name,
    customer: row.customer,
    contract_ref: row.contract_ref || "",
    status: row.status,
    start_date: day(row.start_date),
    due_date: day(row.due_date),
    updated_at: row.updated_at,
  };
}
