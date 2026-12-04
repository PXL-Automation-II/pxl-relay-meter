import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Standard Webhooks, symmetric signatures (v1):
// https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
// The secret is "whsec_" + base64 of 24 to 64 random bytes; the HMAC key is the decoded bytes.
// The signed content is "<webhook-id>.<webhook-timestamp>.<raw body>".

const PREFIX = "whsec_";

export function newSecret(): string {
  return PREFIX + randomBytes(24).toString("base64");
}

function keyBytes(secret: string): Buffer {
  const b64 = secret.startsWith(PREFIX) ? secret.slice(PREFIX.length) : secret;
  return Buffer.from(b64, "base64");
}

/** The webhook-signature header value: "v1,<base64 HMAC-SHA256>". */
export function sign(secret: string, msgId: string, timestampSeconds: number, body: string): string {
  const mac = createHmac("sha256", keyBytes(secret))
    .update(`${msgId}.${timestampSeconds}.${body}`, "utf8")
    .digest("base64");
  return `v1,${mac}`;
}

/**
 * Checks a webhook-signature header (one or more space-separated signatures) and the
 * timestamp tolerance. Used by the tests' receiver; the relay itself only signs.
 */
export function verify(
  secret: string,
  headers: { id: string; timestamp: string; signature: string },
  body: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const ts = Number(headers.timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) return false;
  const expected = Buffer.from(sign(secret, headers.id, ts, body).slice(3), "base64");
  for (const part of headers.signature.split(" ")) {
    const [version, value] = part.split(",", 2);
    if (version !== "v1" || value === undefined) continue;
    const got = Buffer.from(value, "base64");
    if (got.length === expected.length && timingSafeEqual(got, expected)) return true;
  }
  return false;
}
