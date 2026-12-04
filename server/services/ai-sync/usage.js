// What one customer used of the AI platform, read from the AI platform with the shared sync secret (no user session).
// The enterprise meters per customer and module (docs/MODULE_BUILDER_GUIDE.md); AI use is metered in the AI platform's own
// database, so the usage snapshot asks for it here and stores the day's totals next to the other module figures.
import { SIGNATURE_HEADER, signBody } from "./signing.js";

export function usageUrl(config) {
  if (config.usageUrl) return config.usageUrl;
  if (!config.url) return "";
  return config.url.replace(/\/sync\/events\/?$/, "/sync/usage");
}

/** Tokens and cost the AI platform recorded for a tenant since `since` (ISO time). Throws when it cannot be read. */
export async function fetchAiUsage(config, tenantId, since, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const url = usageUrl(config);
  if (!url || !config.secret) throw new Error("AI_SYNC_URL and AI_SYNC_SECRET are required to read AI usage");
  const body = JSON.stringify({ tenant_id: Number(tenantId), since });
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: signBody(config.secret, body, Math.floor(now() / 1000)) },
      body,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch {
    throw new Error("AI usage request failed to connect"); // no URL or secret in the message
  }
  if (!response.ok) throw new Error(`AI usage request was rejected (HTTP ${response.status})`);
  const payload = await response.json();
  return { tokens: Number(payload.quantity || 0), cost_micros: Math.round(Number(payload.total_cost || 0) * 1_000_000) };
}
