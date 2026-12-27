import { createHmac, timingSafeEqual } from "node:crypto";

type Body = string | Uint8Array;
const TOLERANCE_SECONDS = 300;

/** Verify a legacy X-Zernio-Signature or X-Late-Signature. */
export function verifyWebhookSignature(rawBody: Body, signature: string, secret: string): boolean {
  if (!/^[\da-f]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return timingSafeEqual(Buffer.from(signature, "hex"), expected);
}

export function extractWebhookHeaders(request: Request) {
  return {
    signature: request.headers.get("x-zernio-signature") ?? request.headers.get("x-late-signature"),
    event: request.headers.get("x-zernio-event") ?? request.headers.get("x-late-event"),
  };
}

export function hasStandardHeaders(headers: Headers): boolean {
  return ["webhook-id", "webhook-timestamp", "webhook-signature"].some((key) => headers.has(key));
}

// Zernio treats custom secrets as UTF-8 unless the prefix and base64 are both valid.
function signingKey(secret: string): Buffer {
  if (secret.startsWith("whsec_")) {
    try {
      return Buffer.from(atob(secret.slice(6)), "latin1");
    } catch {
      // Invalid base64 is a literal custom secret.
    }
  }
  return Buffer.from(secret);
}

/** Verify the original request bytes, accepting any current v1 signature during rotation. */
export function verifyStandardWebhookSignature(rawBody: Body, headers: Headers, secret: string): boolean {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatures = headers.get("webhook-signature");
  if (!id || !timestamp || !/^\d+$/.test(timestamp) || !signatures) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > TOLERANCE_SECONDS) return false;

  const key = signingKey(secret);
  if (!key.length) return false;
  const digest = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(rawBody).digest("base64");
  const expected = Buffer.from(`v1,${digest}`);
  return signatures.split(/\s+/).some((entry) => {
    const candidate = Buffer.from(entry);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  });
}
