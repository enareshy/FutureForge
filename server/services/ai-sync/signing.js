// HMAC-SHA256 request signing for the enterprise -> AI platform event sync.
//
// Header: `X-Helix-Signature: t=<unix seconds>,v1=<hex hmac>` over `"<t>." + rawBody`.
// The AI platform (ai_api/security/sync_signature.py) verifies the same format and rejects
// timestamps outside its tolerance window, so a captured request cannot be replayed.
import { createHmac } from "node:crypto";

export const SIGNATURE_HEADER = "X-Helix-Signature";

export function signBody(secret, body, timestamp) {
  const digest = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}
