import { sign } from "./signing.ts";
import { USER_AGENT } from "./version.ts";

// A delivery on the wire (WEBHOOK-RELAY.md 12.4, meter contract section 3).

export const RESPONSE_START_BYTES = 1024;
export const NONCE_HEADER = "webhook-relay-nonce";

export const PROOF_HEADERS = {
  intake: "webhook-relay-intake-proof",
  attempt: "webhook-relay-attempt-proof",
  seal: "webhook-relay-seal",
} as const;

export interface DeliveryRequest {
  url: string;
  secret: string;
  eventId: string;
  eventType: string;
  acceptedAt: Date;
  payload: unknown;
  /** The webhook-attempt header: every request counts, 429s included. */
  requestNumber: number;
  isReplay: boolean;
  /** The webhook-relay-nonce the event arrived with, "" for none. */
  nonce: string;
  intakeProof: string;
  seal: string;
}

/** The body is built from the stored event, so it is the same on every attempt. */
export function deliveryBody(r: Pick<DeliveryRequest, "eventId" | "eventType" | "acceptedAt" | "payload">): string {
  return JSON.stringify({ id: r.eventId, type: r.eventType, timestamp: r.acceptedAt.toISOString(), data: r.payload });
}

/**
 * The headers of one attempt. `setupHeaders` (webhook-relay-meter and webhook-relay-setup) come
 * last (M-05): the setup report is the largest header, and AWS WAF inspects only the first 8 KB
 * of a request's headers, so the others stay inside it. `extra` comes just before them.
 */
export function deliveryHeaders(
  r: DeliveryRequest, body: string, attemptProof: string, setupHeaders: Record<string, string>, nowSeconds: number,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": USER_AGENT,
    // The event id: the same on every retry and replay, so receivers can deduplicate.
    "webhook-id": r.eventId,
    "webhook-timestamp": String(nowSeconds),
    "webhook-signature": sign(r.secret, r.eventId, nowSeconds, body),
    "webhook-attempt": String(r.requestNumber),
    [PROOF_HEADERS.intake]: r.intakeProof,
    [PROOF_HEADERS.attempt]: attemptProof,
    [PROOF_HEADERS.seal]: r.seal,
  };
  if (r.isReplay) headers["webhook-replay"] = "true";
  // The nonce sets the size of the work: a receiver that can't derive it (not the lecturer's
  // producer's event) needs it to check the proofs.
  if (r.nonce !== "") headers[NONCE_HEADER] = r.nonce;
  return { ...headers, ...extra, ...setupHeaders };
}
