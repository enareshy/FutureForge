// Vendor statuses, their badge tone, and the moves the server allows from each (a disqualified vendor goes back to candidate first).
export const STATUS = {
  CANDIDATE: { label: "Candidate", tone: "info" },
  QUALIFIED: { label: "Qualified", tone: "good" },
  SUSPENDED: { label: "Suspended", tone: "attention" },
  DISQUALIFIED: { label: "Disqualified", tone: "alert" },
};
export const statusOf = (s) => STATUS[s]?.label || String(s || "").toLowerCase();

export const MOVES = {
  CANDIDATE: [{ to: "QUALIFIED", label: "Qualify" }, { to: "DISQUALIFIED", label: "Disqualify", reason: true }],
  QUALIFIED: [{ to: "SUSPENDED", label: "Suspend", reason: true }, { to: "DISQUALIFIED", label: "Disqualify", reason: true }],
  SUSPENDED: [{ to: "QUALIFIED", label: "Reinstate" }, { to: "DISQUALIFIED", label: "Disqualify", reason: true }],
  DISQUALIFIED: [{ to: "CANDIDATE", label: "Back to candidate" }],
};

export const PROFILE_GROUPS = [
  { title: "Company", fields: [["legal_name", "Legal name"], ["country", "Country (2 letters)"], ["address", "Address"]] },
  { title: "Tax", fields: [["tax_id", "GSTIN / tax id"], ["pan", "PAN"]] },
  { title: "Contact", fields: [["email", "E-mail"], ["phone", "Phone"]] },
  { title: "Commercial", fields: [["currency", "Currency"], ["incoterms", "Incoterms"], ["finance_reference", "Finance system reference"]] },
];
export const PROFILE_FIELDS = PROFILE_GROUPS.flatMap((g) => g.fields);
