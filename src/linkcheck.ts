import { readStart } from "./http.ts";
import { servicesHeaders } from "./services.ts";
import type { LeaseSetup } from "./setup.ts";

// Endpoint verification at the lecturer's linkcheck (WEBHOOK-RELAY.md 5, 12.3). Contract
// (decided 2026-11-25, the key's header from decisions 73 and 74, `setup` from 0.4.2):
// POST {linkcheck} {"url": ..., "setup": {...}} with the student's key, the body's
// x-amz-content-sha256 and the setup report headers. 200 {"acceptable": boolean, "reason"?: string}
// is a verdict; anything else (timeout, connection error, non-2xx, unreadable body) is a failure,
// and LINKCHECK_FAIL_MODE decides.

export type LinkcheckResult =
  | { kind: "acceptable"; durationMs: number }
  | { kind: "refused"; reason: string; durationMs: number }
  | { kind: "unavailable"; error: string; durationMs: number };

/** The most of linkcheck's answer that is read: a verdict is a few hundred bytes. */
export const MAX_LINKCHECK_ANSWER_BYTES = 64 * 1024;

export interface LinkcheckOptions {
  url: string;
  timeoutMs: number;
  receiverKey: string;
  /** The setup report headers (webhook-relay-meter, webhook-relay-setup). */
  headers: Record<string, string>;
  /** The `setup` field of the body (contract 0.4.2). */
  setup: LeaseSetup;
  now?: () => number;
}

export async function linkcheck(o: LinkcheckOptions, endpointUrl: string): Promise<LinkcheckResult> {
  const now = o.now ?? Date.now;
  const started = now();
  const took = () => now() - started;
  try {
    const body = JSON.stringify({ url: endpointUrl, setup: o.setup });
    const res = await fetch(o.url, {
      method: "POST",
      headers: { ...servicesHeaders(o.receiverKey, body), ...o.headers },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    const text = await readStart(res.body, MAX_LINKCHECK_ANSWER_BYTES);
    if (res.status !== 200) return { kind: "unavailable", error: `linkcheck answered ${res.status}`, durationMs: took() };
    let answer: { acceptable?: unknown; reason?: unknown } | null;
    try {
      answer = JSON.parse(text);
    } catch {
      return { kind: "unavailable", error: "linkcheck answer is not JSON", durationMs: took() };
    }
    if (answer?.acceptable === true) return { kind: "acceptable", durationMs: took() };
    if (answer?.acceptable === false) {
      const reason = typeof answer.reason === "string" && answer.reason ? answer.reason.slice(0, 500) : "not acceptable";
      return { kind: "refused", reason, durationMs: took() };
    }
    return { kind: "unavailable", error: "linkcheck answer has no acceptable field", durationMs: took() };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    const error = e.name === "TimeoutError" ? `timeout after ${o.timeoutMs} ms` : (e.cause?.code ?? e.message);
    return { kind: "unavailable", error, durationMs: took() };
  }
}
