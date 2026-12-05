import { servicesHeaders } from "./services.ts";
import type { SetupReport } from "./setup.ts";

// Endpoint verification at the lecturer's linkcheck (WEBHOOK-RELAY.md 5, 12.3). Contract
// (decided 2026-11-25, the key's header from decisions 73 and 74): POST {linkcheck} {"url": ...}
// with the student's key, the body's x-amz-content-sha256 and the setup report headers. 200 {"acceptable": boolean, "reason"?: string} is a verdict;
// anything else (timeout, connection error, non-2xx, unreadable body) is a failure, and
// LINKCHECK_FAIL_MODE decides.

export type LinkcheckResult =
  | { kind: "acceptable"; durationMs: number }
  | { kind: "refused"; reason: string; durationMs: number }
  | { kind: "unavailable"; error: string; durationMs: number };

export interface LinkcheckOptions {
  url: string;
  timeoutMs: number;
  receiverKey: string;
  setup: SetupReport;
}

export async function linkcheck(o: LinkcheckOptions, endpointUrl: string): Promise<LinkcheckResult> {
  const started = Date.now();
  const took = () => Date.now() - started;
  try {
    const body = JSON.stringify({ url: endpointUrl });
    const res = await fetch(o.url, {
      method: "POST",
      headers: { ...servicesHeaders(o.receiverKey, body), ...o.setup.headers },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    const text = await res.text();
    if (res.status !== 200) return { kind: "unavailable", error: `linkcheck answered ${res.status}`, durationMs: took() };
    let answer: { acceptable?: unknown; reason?: unknown };
    try {
      answer = JSON.parse(text);
    } catch {
      return { kind: "unavailable", error: "linkcheck answer is not JSON", durationMs: took() };
    }
    if (answer.acceptable === true) return { kind: "acceptable", durationMs: took() };
    if (answer.acceptable === false) {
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
