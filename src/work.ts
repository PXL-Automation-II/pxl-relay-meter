import { createHash, pbkdf2 } from "node:crypto";
import bcrypt from "bcryptjs";

// The artificial work and its proofs (meter contract section 1). The work is
// PBKDF2-HMAC-SHA256 with a fixed number of rounds; its result is the proof. Anyone can
// recalculate a proof, so it needs no secret, and it can't be made without doing the work.

/**
 * Rounds per unit of work, per processor architecture, so that a unit costs about the same time
 * on both: 150,000 rounds take 122 ms on a t3.small (x86) but 33.5 ms on a t4g.small (Graviton2
 * has SHA-256 instructions), so ARM does 548,000 rounds per unit, about 122 ms as well. A proof
 * checker accepts either count. Measured on 2026-12-04 with calibrate/bench.mjs, one thread, on
 * Amazon Linux's Node 22 (v22.23.5, OpenSSL 3.5.8; see calibrate/results-2026-12-04.txt), not on
 * the image's Node 26: PBKDF2 is OpenSSL's code in both, but the image itself was not timed.
 */
export const ROUNDS_BY_ARCH = {
  x64: { intake: 150_000, attempt: 150_000 },
  arm64: { intake: 548_000, attempt: 548_000 },
} as const;

/** The rounds for this machine's architecture; anything but arm64 counts as x86. */
export function roundsFor(arch: string = process.arch): { intake: number; attempt: number } {
  return arch === "arm64" ? ROUNDS_BY_ARCH.arm64 : ROUNDS_BY_ARCH.x64;
}

export const ROUNDS_PER_UNIT = roundsFor();
/**
 * The bcrypt cost of the seal (pgcrypto gen_salt('bf', SEAL_COST)): 9.4 ms per event on a
 * db.t4g.micro (cost 8 took 18.5 ms, cost 6 4.7 ms; calibrated 2026-12-04).
 */
export const SEAL_COST = 7;
/**
 * A seal as /v1/send accepts it: bcrypt ($2a$ from pgcrypto, $2b$ from bcryptjs) at exactly
 * SEAL_COST, as the lecturer's services check it. A cheaper cost would make the database's work
 * cheaper (cost 4 is 8 times less), so it is refused.
 */
export const SEAL_PATTERN = new RegExp(`^\\$2[ab]\\$${String(SEAL_COST).padStart(2, "0")}\\$[./A-Za-z0-9]{53}$`);
export const SALTS = { intake: "pxl-relay/intake/v1", attempt: "pxl-relay/attempt/v1" } as const;
export const PROOF_BYTES = 16;
export const POOL_SIZE = 2;

export type ProofKind = keyof typeof SALTS;

/** The size of a message's work, from its id: the same on every attempt and every rerun. */
export function units(eventId: string): number {
  const u = createHash("sha256").update(eventId, "utf8").digest().readUInt32BE(0) / 2 ** 32;
  return u < 0.75 ? 0.6 : u < 0.95 ? 1.5 : 5;
}

export function rounds(perUnit: number, eventId: string): number {
  return Math.max(1, Math.round(perUnit * units(eventId)));
}

/** intake: `<event id>:<nonce>`; attempt: `<event id>:<webhook-attempt>`. */
export function proofPassword(eventId: string, extra: string | number): string {
  return `${eventId}:${extra}`;
}

/** The proof itself: 16 bytes of PBKDF2, hex. */
export function computeProof(kind: ProofKind, eventId: string, extra: string | number, perUnit: number): Promise<string> {
  return new Promise((resolve, reject) =>
    pbkdf2(proofPassword(eventId, extra), SALTS[kind], rounds(perUnit, eventId), PROOF_BYTES, "sha256", (err, key) =>
      err ? reject(err) : resolve(key.toString("hex"))));
}

export const PROOF_PATTERN = /^[0-9a-f]{32}$/;

export function computeSeal(eventId: string, cost: number): Promise<string> {
  return bcrypt.hash(eventId, cost);
}

export function checkSeal(eventId: string, seal: string): Promise<boolean> {
  return bcrypt.compare(eventId, seal);
}

/**
 * A fixed pool: at most `size` pieces of work at the same time, the rest wait in order.
 * 2 matches the 2 vCPUs of every allowed instance size, so a process can't buy more work
 * per second than its machine has.
 */
export class WorkPool {
  readonly size: number;
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(size: number = POOL_SIZE) {
    if (!(size >= 1)) throw new Error("WorkPool needs a size of at least 1");
    this.size = size;
  }

  get stats(): { size: number; active: number; queued: number } {
    return { size: this.size, active: this.active, queued: this.waiting.length };
  }

  /**
   * Runs `fn` when a place is free. Waiting for the place gives up with WaitGivenUp after
   * `maxWaitMs` or when `signal` is aborted; work that has started always finishes.
   */
  async run<T>(fn: () => Promise<T>, o: { maxWaitMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    if (this.active >= this.size) await this.place(o);
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  /** Waits in line for a place, handed over by the work before it. */
  private place(o: { maxWaitMs?: number; signal?: AbortSignal }): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (o.signal?.aborted) return reject(new WaitGivenUp("the caller has gone"));
      const quit = (why: string) => () => {
        const i = this.waiting.indexOf(handOver);
        if (i >= 0) this.waiting.splice(i, 1);
        done();
        reject(new WaitGivenUp(why));
      };
      const onAbort = quit("the caller has gone");
      const timer = o.maxWaitMs === undefined ? undefined : setTimeout(quit(`no place within ${o.maxWaitMs} ms`), Math.max(0, o.maxWaitMs));
      const done = () => {
        clearTimeout(timer);
        o.signal?.removeEventListener("abort", onAbort);
      };
      const handOver = () => {
        done();
        resolve();
      };
      o.signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(handOver);
    });
  }
}

/** A wait for the work pool given up: nothing ran. */
export class WaitGivenUp extends Error {}
