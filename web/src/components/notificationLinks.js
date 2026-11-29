// A notification's `deep_link` is data from the server. Only in-app paths are followed with the
// router; anything else (javascript:, protocol-relative, other origins) is not navigated to by
// the app. Following an in-app path never grants access: the destination page's own API calls
// still enforce authentication, permission and tenant scope.

/** Returns the in-app path for a deep link, or null when it is not a safe internal path. */
export function internalPath(link) {
  if (typeof link !== "string") return null;
  const value = link.trim();
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  return value;
}

/** Returns the link when it is an absolute http(s) URL, otherwise null. */
export function externalUrl(link) {
  if (typeof link !== "string") return null;
  try {
    const url = new URL(link.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Compact relative time ("just now", "5m", "3h", "2d") for lists; the full time goes in a title. */
export function timeAgo(value, now = Date.now()) {
  if (!value) return "";
  const diff = now - new Date(value).getTime();
  if (Number.isNaN(diff)) return "";
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
