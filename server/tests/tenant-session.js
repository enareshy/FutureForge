// Test helper: act inside another customer the way the product does.
//
// A request's customer comes only from the server session (data-model phase 1, step 3). A platform administrator who
// needs to work inside another customer selects it on the session (POST /api/tenants/:id/select), which is what the
// console does; a header or `?tenantId=` on the request no longer has any effect.
//
// `send(method, path, token, body)` is any function that performs one HTTP call and resolves { status, body }; each
// test file already has one of its own, so this helper does not dictate how requests are made.

export async function currentTenantId(send, token) {
  const me = await send("GET", "/api/auth/me", token);
  return me.body?.tenant?.id ?? null;
}

export async function selectTenant(send, token, tenantId) {
  const res = await send("POST", `/api/tenants/${tenantId}/select`, token);
  if (res.status !== 200) throw new Error(`selecting tenant ${tenantId} failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res;
}

/** Runs `fn` with `token`'s session pointed at `tenantId`, then points it back where it was. */
export async function inTenant(send, token, tenantId, fn) {
  const previous = await currentTenantId(send, token);
  await selectTenant(send, token, tenantId);
  try {
    return await fn();
  } finally {
    if (previous !== null && Number(previous) !== Number(tenantId)) await selectTenant(send, token, previous);
  }
}
