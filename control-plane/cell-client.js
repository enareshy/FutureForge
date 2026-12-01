// Talks to one cell's API as a platform-administrator service account. The cell stays the authority for its own tenants
// and licences; the control plane only tells it what to do. Credentials come from the control plane's secret, never the catalogue.
export class CellError extends Error {
  constructor(message, { status = 0, body = null } = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/** credentials: { username, password } of a platform-admin service account of that cell (without MFA). */
export function createCellClient({ cell, credentials, fetchImpl = fetch, timeoutMs = 15000 }) {
  const base = String(cell.api_url).replace(/\/+$/, "");
  let token = null;

  async function call(method, path, body, { auth = true, retry = true } = {}) {
    const headers = { "content-type": "application/json" };
    if (auth) {
      if (!token) await login();
      headers.authorization = `Bearer ${token}`;
    }
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new CellError(`Cell ${cell.code} unreachable: ${err.message}`);
    }
    if (res.status === 401 && auth && retry) {
      token = null;
      return call(method, path, body, { auth, retry: false });
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) throw new CellError(`Cell ${cell.code} answered ${res.status} for ${method} ${path}`, { status: res.status, body: json });
    return json;
  }

  async function login() {
    if (!credentials?.username || !credentials?.password) throw new CellError(`No credentials configured for cell ${cell.code}`);
    const out = await call("POST", "/api/auth/login", { username: credentials.username, password: credentials.password }, { auth: false });
    if (!out?.token) throw new CellError(`Cell ${cell.code} did not return a session (is MFA on for the service account?)`);
    token = out.token;
  }

  const enc = encodeURIComponent;
  return {
    /** The cell's tenant for this code, created when missing. Safe to repeat. */
    async ensureTenant({ code, name }) {
      const found = await call("GET", `/api/tenants?q=${enc(code)}`);
      const existing = (found?.items || []).find((t) => t.code === code);
      if (existing) return existing;
      return call("POST", "/api/tenants", { code, name });
    },
    setTenantActive: (tenantId, active) => call("POST", `/api/tenants/${enc(tenantId)}/${active ? "activate" : "deactivate"}`, {}),
    putModule: (tenantId, code, body) => call("PUT", `/api/v1/deployment/tenants/${enc(tenantId)}/modules/${enc(code)}`, body),
    removeModule: (tenantId, code) => call("DELETE", `/api/v1/deployment/tenants/${enc(tenantId)}/modules/${enc(code)}`),
    snapshotUsage: (tenantId) => call("POST", `/api/v1/deployment/tenants/${enc(tenantId)}/usage/snapshot`, {}),
    usage: (tenantId, from, to) => call("GET", `/api/v1/deployment/tenants/${enc(tenantId)}/usage?from=${enc(from)}&to=${enc(to)}`),
  };
}

/** Credentials by cell code, from CONTROL_PLANE_CELL_CREDENTIALS (JSON) or a file named by CONTROL_PLANE_CELL_CREDENTIALS_FILE. */
export function loadCellCredentials(env = process.env, readFile = null) {
  const raw = env.CONTROL_PLANE_CELL_CREDENTIALS || (env.CONTROL_PLANE_CELL_CREDENTIALS_FILE && readFile ? readFile(env.CONTROL_PLANE_CELL_CREDENTIALS_FILE) : "");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("The cell credentials are not valid JSON");
  }
}
