// Configuration for the AI sync bridge. Everything is opt-in: with AI_SYNC_ENABLED unset the
// `ai.forward` handler is a no-op, so enterprise behaviour is unchanged until it is turned on.
const TRUE = /^(1|true|yes|on)$/i;

export function readAiSyncConfig(env = process.env) {
  return {
    enabled: TRUE.test(String(env.AI_SYNC_ENABLED || "")),
    url: String(env.AI_SYNC_URL || "").trim(),
    secret: String(env.AI_SYNC_SECRET || ""),
    driftUrl: String(env.AI_SYNC_DRIFT_URL || "").trim(), // optional; defaults to the events URL with /sync/drift
    usageUrl: String(env.AI_SYNC_USAGE_URL || "").trim(), // optional; defaults to the events URL with /sync/usage
    timeoutMs: Math.max(500, Number(env.AI_SYNC_TIMEOUT_MS) || 5000),
  };
}
