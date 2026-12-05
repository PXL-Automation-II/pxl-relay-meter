import { servicesHeaders } from "./services.ts";
import { METER_VERSION } from "./version.ts";

// The daily budget, leased from the lecturer's services in blocks (contract section 4):
// POST {services}/budget/lease with the student's key. The services count per student key
// over the last 24 hours. The meter keeps a small stock and asks for the next block before the
// stock runs out. Only a local development run (APP_ENV=dev, off AWS) has an allowance of its
// own, for when no services are set or reachable; anywhere else (decision 72) nothing is
// granted while the services can't be reached, and the meter asks again after a few seconds.

export const KINDS = ["events", "attempts", "receiver"] as const;
export type Kind = (typeof KINDS)[number];

export const BLOCK = 100;
/** Ask for the next block when the stock drops below this. */
export const REFILL_BELOW = 20;
export const FALLBACK: Record<Kind, number> = { events: 1000, attempts: 2000, receiver: 2000 };
export const FALLBACK_WINDOW_MS = 24 * 3600_000;
/** After a refusal (nothing granted) the meter asks again after this long. */
export const REFUSED_MS = 60_000;
/** Without a local allowance: services that can't be reached are asked again after this long. */
export const UNREACHABLE_MS = 5_000;
export const LEASE_TIMEOUT_MS = 3000;

export interface LeaseAnswer {
  kind: Kind;
  granted: number;
  used?: number;
  limit?: number;
  window_hours?: number;
  gates?: { events_per_s?: number; deliveries_per_s?: number };
  min_version?: string;
}

export interface KindStatus {
  stock: number;
  used?: number;
  limit?: number;
  source: "services" | "fallback" | "none";
  refused_for_s?: number;
  error?: string;
}

export type Take = { ok: true } | { ok: false; retryAfterS: number };

export interface BudgetOptions {
  servicesUrl?: string;
  receiverKey?: string;
  /** Only in a local development run: a small allowance of the meter's own (FALLBACK). */
  localAllowance: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onAnswer?: (a: LeaseAnswer) => void;
}

export class Budget {
  private readonly o: BudgetOptions;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly stock: Record<Kind, number> = { events: 0, attempts: 0, receiver: 0 };
  private readonly inflight: Partial<Record<Kind, Promise<void>>> = {};
  private readonly refusedUntil: Record<Kind, number> = { events: 0, attempts: 0, receiver: 0 };
  private readonly status: Record<Kind, KindStatus> = {
    events: { stock: 0, source: "none" }, attempts: { stock: 0, source: "none" }, receiver: { stock: 0, source: "none" },
  };
  private fallbackStart = 0;
  private readonly fallbackUsed: Record<Kind, number> = { events: 0, attempts: 0, receiver: 0 };
  minVersion?: string;

  constructor(o: BudgetOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  /** Takes one from the stock, leasing a block first when it is empty. */
  async take(kind: Kind): Promise<Take> {
    if (this.stock[kind] < 1) {
      const wait = this.refusedUntil[kind] - this.now();
      if (wait > 0) return { ok: false, retryAfterS: Math.ceil(wait / 1000) };
      await this.refill(kind);
      if (this.stock[kind] < 1) {
        return { ok: false, retryAfterS: Math.max(1, Math.ceil((this.refusedUntil[kind] - this.now()) / 1000)) };
      }
    }
    this.stock[kind] -= 1;
    if (this.stock[kind] < REFILL_BELOW && this.refusedUntil[kind] <= this.now()) void this.refill(kind);
    return { ok: true };
  }

  /** Puts one back that was taken but not used (nothing was sent). */
  giveBack(kind: Kind): void {
    this.stock[kind] += 1;
  }

  view(): Record<Kind, KindStatus> {
    const out = {} as Record<Kind, KindStatus>;
    for (const k of KINDS) {
      const left = this.refusedUntil[k] - this.now();
      out[k] = { ...this.status[k], stock: this.stock[k], ...(left > 0 ? { refused_for_s: Math.ceil(left / 1000) } : {}) };
    }
    return out;
  }

  /** One lease at a time per kind; callers that arrive meanwhile wait for the same one. */
  private refill(kind: Kind): Promise<void> {
    this.inflight[kind] ??= this.lease(kind).finally(() => delete this.inflight[kind]);
    return this.inflight[kind]!;
  }

  private async lease(kind: Kind): Promise<void> {
    if (!this.o.servicesUrl || !this.o.receiverKey) return this.fallback(kind, "no SERVICES_URL or RECEIVER_KEY: local allowance");
    let res: Response;
    try {
      const body = JSON.stringify({ kind, n: BLOCK });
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
    const text = await res.text().catch(() => "");
    if (res.status >= 500) return this.fallback(kind, `services answered ${res.status}`);
    if (res.status !== 200) {
      // Reached, but refused (a wrong key, an outdated meter): nothing is granted.
      this.refuse(kind, { source: "services", error: `services answered ${res.status}: ${text.slice(0, 200)}` });
      return;
    }
    let a: LeaseAnswer;
    try {
      a = JSON.parse(text) as LeaseAnswer;
    } catch {
      return this.fallback(kind, "services answer is not JSON");
    }
    const granted = Number.isInteger(a.granted) && a.granted > 0 ? Math.min(a.granted, BLOCK * 10) : 0;
    if (typeof a.min_version === "string") this.minVersion = a.min_version;
    this.o.onAnswer?.(a);
    this.stock[kind] += granted;
    this.status[kind] = { stock: this.stock[kind], source: "services", used: a.used, limit: a.limit };
    if (granted === 0) this.refuse(kind, { source: "services", used: a.used, limit: a.limit, error: "budget used up" });
  }

  private fallback(kind: Kind, why: string): void {
    if (!this.o.localAllowance) {
      this.refuse(kind, { source: "services", error: why }, UNREACHABLE_MS);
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
    if (granted <= 0) this.refuse(kind, this.status[kind]);
  }

  private refuse(kind: Kind, s: Omit<KindStatus, "stock">, forMs = REFUSED_MS): void {
    this.refusedUntil[kind] = this.now() + forMs;
    this.status[kind] = { ...s, stock: this.stock[kind] };
  }
}
