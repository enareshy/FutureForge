// The supplier portal's own client. It never sends the staff token and the staff client never sends this one: a vendor signs in separately and keeps
// its portal token in this tab only (sessionStorage), so closing the tab signs the vendor out.
const KEY = "helix_portal_token";
const BASE = "/api/v1/portal";

export const portalToken = () => sessionStorage.getItem(KEY);
export const setPortalToken = (t) => (t ? sessionStorage.setItem(KEY, t) : sessionStorage.removeItem(KEY));

async function call(path, { method = "GET", body } = {}) {
  const headers = { Accept: "application/json" };
  const token = portalToken();
  if (token) headers["X-Portal-Token"] = token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

const seg = encodeURIComponent;
export const portalApi = {
  login: (body) => call("/login", { method: "POST", body }),
  accept: (body) => call("/accept", { method: "POST", body }),
  logout: () => call("/logout", { method: "POST" }),
  me: () => call("/me"),
  rfqs: () => call("/rfqs"),
  rfq: (ref) => call(`/rfqs/${seg(ref)}`),
  ask: (ref, question) => call(`/rfqs/${seg(ref)}/questions`, { method: "POST", body: { question } }),
  bid: (ref, body) => call(`/rfqs/${seg(ref)}/bid`, { method: "POST", body }),
  decline: (ref, reason) => call(`/rfqs/${seg(ref)}/decline`, { method: "POST", body: { reason } }),
  orders: () => call("/orders"),
  order: (ref) => call(`/orders/${seg(ref)}`),
  acknowledge: (ref, body) => call(`/orders/${seg(ref)}/acknowledge`, { method: "POST", body }),
  shippingNotice: (ref, body) => call(`/orders/${seg(ref)}/shipping-notices`, { method: "POST", body }),
  invoices: () => call("/invoices"),
  profile: () => call("/profile"),
  requestProfile: (body) => call("/profile/requests", { method: "POST", body }),
  requestDocument: (body) => call("/documents/requests", { method: "POST", body }),
  withdraw: (id) => call(`/requests/${id}/withdraw`, { method: "POST" }),
  users: () => call("/users"),
  inviteUser: (body) => call("/users", { method: "POST", body }),
  reinvite: (id) => call(`/users/${id}/reinvite`, { method: "POST" }),
  setUser: (id, action) => call(`/users/${id}/${action}`, { method: "POST" }),
};
