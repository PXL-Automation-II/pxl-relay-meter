import { readStart } from "./http.ts";
import { servicesHeaders } from "./services.ts";
import type { LeaseSetup } from "./setup.ts";
import { compareVersions, METER_VERSION } from "./version.ts";

// The daily budget, leased from the lecturer's services in blocks (contract section 4):
// POST {services}/budget/lease with the student's key. The services count per student key
// over the last 24 hours. The meter keeps a small stock and asks for the next block before the
// stock runs out. Only a local development run (APP_ENV=dev, off AWS) has an allowance of its
// own, for when no services are set or reachable; anywhere else (decision 72) nothing is
// granted while the services can't be reached, and the meter asks again after a few seconds.
// Since 0.4.2 every lease carries the meter's `setup` (contract 0.4.2), so the services can
// refuse a lease from a meter that isn't prod, on AWS, with its speed limits on.

export const KINDS = ["events", "attempts", "receiver"] as const;
export type Kind = (typeof KINDS)[number];

export const BLOCK = 100;
/** Ask for the next block when the stock drops below this. */
export const REFILL_BELOW = 20;
export const FALLBACK: Record<Kind, number> = { events: 1000, attempts: 2000, receiver: 2000 };
export const FALLBACK_WINDOW_MS = 24 * 3600_000;
/** After a refusal (nothing granted) the meter asks again after this long, unless the answer's Retry-After says otherwise. */
export const REFUSED_MS = 60_000;
/** A Retry-After on a refused lease is honoured within these bounds (seconds). */
export const RETRY_AFTER_RANGE_S = { min: 1, max: 900 } as const;
/** Without a local allowance: services that can't be reached are asked again after this long. */
export const UNREACHABLE_MS = 5_000;
export const LEASE_TIMEOUT_MS = 3000;
/**
 * A caller that finds the stock empty waits for at most this many leases (M-14): after a burst
 * that used up one block, the next lease is usually already on its way. With LEASE_TIMEOUT_MS
 * that is at most 6 s per kind, 12 s for a send (attempts and receiver): inside its 15 s.
 */
export const MAX_LEASE_ROUNDS = 2;
/** The most of a services answer that is read (M-29): a lease answer is a few hundred bytes. */
export const MAX_ANSWER_BYTES = 64 * 1024;

export interface LeaseAnswer {
  kind: Kind;
  granted: number;
  used?: number;
  limit?: number;
  window_hours?: number;
  gates?: { events_per_s?: number; deliveries_per_s?: number };
  min_version?: string | null;
  /** From when min_version holds (ISO time); before it, an older meter is still granted. */
  min_version_from?: string | null;
  /** Why nothing was granted, when the services refused (an outdated meter, a setup they refuse). */
  refused?: string;
}

export interface KindStatus {
  stock: number;
  used?: number;
  limit?: number;
  source: "services" | "fallback" | "none";
  refused_for_s?: number;
  error?: string;
}

/**
 * Why nothing was taken: "budget" when the daily budget is used up; "services_unavailable" when
 * the lecturer's services can't be reached or refused the lease for another reason (a wrong key,
 * the WAF, the kill switch, an outdated meter, a refused setup: /healthz says which); "rate" when
 * a burst of callers emptied the stock faster than leases came in.
 */
export type Refusal = "budget" | "services_unavailable" | "rate";
export type Take = { ok: true } | { ok: false; retryAfterS: number; reason: Refusal };

export type Log = (msg: string, fields?: Record<string, unknown>) => void;

export interface BudgetOptions {
  servicesUrl?: string;
  receiverKey?: string;
  /** Only in a local development run: a small allowance of the meter's own (FALLBACK). */
  localAllowance: boolean;
  /** The `setup` field every lease carries (contract 0.4.2). */
  setup?: () => LeaseSetup;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onAnswer?: (a: LeaseAnswer) => void;
  log?: Log;
}

export class Budget {
  private readonly o: BudgetOptions;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly log: Log;
  private readonly stock: Record<Kind, number> = { events: 0, attempts: 0, receiver: 0 };
  private readonly inflight: Partial<Record<Kind, Promise<void>>> = {};
  private readonly refusedUntil: Record<Kind, number> = { events: 0, attempts: 0, receiver: 0 };
  private readonly refusedWhy: Record<Kind, Refusal> = { events: "budget", attempts: "budget", receiver: "budget" };
  private readonly status: Record<Kind, KindStatus> = {
    events: { stock: 0, source: "none" }, attempts: { stock: 0, source: "none" }, receiver: { stock: 0, source: "none" },
  };
  private fallbackStart = 0;
  private readonly fallbackUsed: Record<Kind, number> = { events: 0, attempts: 0, receiver: 0 };
  minVersion?: string;
  minVersionFrom?: string;

  constructor(o: BudgetOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.log = o.log ?? (() => {});
  }

  /** Takes one from the stock, leasing a block first when it is empty. */
  async take(kind: Kind): Promise<Take> {
    for (let round = 0; this.stock[kind] < 1; round++) {
      const wait = this.refusedUntil[kind] - this.now();
      if (wait > 0) return { ok: false, retryAfterS: Math.max(1, Math.ceil(wait / 1000)), reason: this.refusedWhy[kind] };
      // Leases came in but others took the stock first: busy, not out of budget.
      if (round >= MAX_LEASE_ROUNDS) return { ok: false, retryAfterS: 1, reason: "rate" };
      await this.refill(kind);
    }
    this.stock[kind] -= 1;
    if (this.stock[kind] < REFILL_BELOW && this.refusedUntil[kind] <= this.now()) void this.refill(kind);
    return { ok: true };
  }

  /** Puts one back that was taken but not used (nothing was sent). */
  giveBack(kind: Kind): void {
    this.stock[kind] += 1;
  }

  /** Whether min_version is above this meter's version and has taken effect (min_version_from passed). */
  outdated(): boolean {
    if (this.minVersion === undefined || compareVersions(METER_VERSION, this.minVersion) >= 0) return false;
    const from = this.minVersionFrom === undefined ? Number.NaN : Date.parse(this.minVersionFrom);
    return Number.isNaN(from) || from <= this.now();
  }

  view(): Record<Kind, KindStatus> {
    const out = {} as Record<Kind, KindStatus>;
    for (const k of KINDS) {
      const left = this.refusedUntil[k] - this.now();
      out[k] = { ...this.status[k], stock: this.stock[k], ...(left > 0 ? { refused_for_s: Math.ceil(left / 1000) } : {}) };
    }
    return out;
  }

  /**
   * One lease at a time per kind; callers that arrive meanwhile wait for the same one. It never
   * rejects (M-12): anything unexpected counts as services that can't be reached.
   */
  private refill(kind: Kind): Promise<void> {
    this.inflight[kind] ??= this.lease(kind)
      .catch((err: unknown) => this.fallback(kind, `lease failed: ${(err as Error)?.message ?? String(err)}`))
      .finally(() => delete this.inflight[kind]);
    return this.inflight[kind]!;
  }

  private async lease(kind: Kind): Promise<void> {
    if (!this.o.servicesUrl || !this.o.receiverKey) return this.fallback(kind, "no SERVICES_URL or RECEIVER_KEY: local allowance");
    let res: Response;
    try {
      const body = JSON.stringify({ kind, n: BLOCK, ...(this.o.setup ? { setup: this.o.setup() } : {}) });
      res = await this.fetchImpl(`${this.o.servicesUrl}/budget/lease`, {
        method: "POST",
        headers: { ...servicesHeaders(this.o.receiverKey, body), "webhook-relay-meter": METER_VERSION },
        body,
        // An answer only from the lecturer's services themselves, never from where they redirect.
        redirect: "error",
        signal: AbortSignal.timeout(LEASE_TIMEOUT_MS),
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      return this.fallback(kind, `services unreachable: ${e.name === "TimeoutError" ? "timeout" : (e.cause?.code ?? e.message)}`);
    }
    const text = await readStart(res.body, MAX_ANSWER_BYTES).catch(() => "");
    if (res.status >= 500) return this.fallback(kind, `services answered ${res.status}`);
    if (res.status !== 200) {
      // Reached, but refused (a wrong key, the WAF, the kill switch, a refused setup): nothing is
      // granted, and the services' Retry-After says when to ask again.
      this.refuse(kind, "services_unavailable", { source: "services", error: `services answered ${res.status}: ${text.slice(0, 200)}` },
        retryAfterMs(res.headers.get("retry-after"), this.now()) ?? REFUSED_MS);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return this.fallback(kind, "services answer is not JSON");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return this.fallback(kind, "services answer is not a lease answer");
    const a = parsed as LeaseAnswer;
    const granted = Number.isInteger(a.granted) && a.granted > 0 ? Math.min(a.granted, BLOCK * 10) : 0;
    if (typeof a.min_version === "string") {
      this.minVersion = a.min_version;
      this.minVersionFrom = typeof a.min_version_from === "string" ? a.min_version_from : undefined;
    } else if (a.min_version === null) {
      this.minVersion = undefined;
      this.minVersionFrom = undefined;
    }
    this.o.onAnswer?.(a);
    const wasRefused = this.status[kind].error !== undefined;
    this.stock[kind] += granted;
    const used = typeof a.used === "number" ? a.used : undefined;
    const limit = typeof a.limit === "number" ? a.limit : undefined;
    this.status[kind] = { stock: this.stock[kind], source: "services", used, limit };
    if (granted === 0) {
      const refused = typeof a.refused === "string" && a.refused !== "" ? a.refused.slice(0, 200) : undefined;
      this.refuse(kind, refused ? "services_unavailable" : "budget", { source: "services", used, limit, error: refused ?? "budget used up" });
    } else if (wasRefused) {
      this.log("budget lease granted again", { kind, granted });
    }
  }

  private fallback(kind: Kind, why: string): void {
    if (!this.o.localAllowance) {
      this.refuse(kind, "services_unavailable", { source: "services", error: why }, UNREACHABLE_MS);
      return;
    }
    const t = this.now();
    if (t - this.fallbackStart >= FALLBACK_WINDOW_MS) {
      this.fallbackStart = t;
      for (const k of KINDS) this.fallbackUsed[k] = 0;
    }
    const granted = Math.min(BLOCK, FALLBACK[kind] - this.fallbackUsed[kind]);
    this.fallbackUsed[kind] += Math.max(0, granted);
    this.stock[kind] += Math.max(0, granted);
    this.status[kind] = { stock: this.stock[kind], source: "fallback", used: this.fallbackUsed[kind], limit: FALLBACK[kind], error: why };
    if (granted <= 0) this.refuse(kind, "budget", this.status[kind]);
  }

  private refuse(kind: Kind, why: Refusal, s: Omit<KindStatus, "stock">, forMs = REFUSED_MS): void {
    // Logged when the reason changes, not on every retry (M-21).
    if (this.status[kind].error !== s.error) this.log("budget lease refused", { kind, reason: why, error: s.error, retry_in_s: Math.ceil(forMs / 1000) });
    this.refusedUntil[kind] = this.now() + forMs;
    this.refusedWhy[kind] = why;
    this.status[kind] = { ...s, stock: this.stock[kind] };
  }
}

/** A Retry-After header (seconds or an HTTP date) as ms from `now`, within RETRY_AFTER_RANGE_S; undefined without one. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const v = header.trim();
  const s = /^\d+$/.test(v) ? Number(v) : (Date.parse(v) - now) / 1000;
  if (Number.isNaN(s)) return undefined;
  return Math.min(RETRY_AFTER_RANGE_S.max, Math.max(RETRY_AFTER_RANGE_S.min, Math.ceil(s))) * 1000;
}
