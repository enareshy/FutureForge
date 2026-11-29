// Small, pure helpers for client-side checks. They never replace server validation.

export function isBlank(value) {
  return value === null || value === undefined || String(value).trim() === "";
}

/** { name: "Name" } -> { name: "Name is required." } for every blank value. */
export function requiredErrors(values, labels) {
  const errors = {};
  for (const [name, label] of Object.entries(labels)) {
    if (isBlank(values[name])) errors[name] = `${label} is required.`;
  }
  return errors;
}

/** ISO dates (yyyy-mm-dd) compare lexicographically; returns a message when `to` precedes `from`. */
export function dateOrderError(from, to, message = "End date must not be before the start date.") {
  return from && to && to < from ? message : undefined;
}
