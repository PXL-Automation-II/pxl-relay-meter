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
 *
 * What this parity covers (review M-11): the time of one unit on one thread, not the throughput
 * of the pool of 2. A t3.small's 2 vCPUs are the two hyperthreads of one core, so two threads
 * there reach 11.6 units a second, while a t4g.small's are 2 real cores: 14.6 units a second at
 * 548,000 rounds (53.33 a second at 150,000), about 26% more capacity on ARM. Parity at pool 2
 * would take more rounds on ARM, not fewer: 150,000 x 53.33 / 11.6, about 690,000.
 * Changing the ARM count changes what the lecturer's proof checkers accept, so it waits for a new
 * calibration (calibrate/ now runs the bench in the meter's own image and prints the count for
 * parity at pool 2). Both instance families run in unlimited mode in the Learner Lab: work above
 * the baseline spends CPU credits, and surplus credits are billed to the student's budget.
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
/** v2 since meter 0.4.0: the size of the work comes from the nonce (decision 72). */
export const SALTS = { intake: "pxl-relay/intake/v2", attempt: "pxl-relay/attempt/v2" } as const;
export const PROOF_BYTES = 16;
export const POOL_SIZE = 2;
/**
 * The most pieces of work that wait for a place (M-06): beyond it a call is refused at once
 * (429 rate) instead of joining a queue that can only grow. At about 16 units a second on 2
 * threads, 256 waiting pieces are about the 15 s a caller may wait (PRE_SEND_LIMIT_MS).
 */
export const MAX_QUEUE = 256;

export type ProofKind = keyof typeof SALTS;

/** An event as its work sees it: its id and the nonce it arrived with ("" for none). */
export interface WorkInput {
  eventId: string;
  nonce: string;
}

/**
 * The size of an event's work, the same for its intake and every attempt (decision 72, agreed
 * with the lecturer's services): from the nonce when there is one, which comes from the
 * lecturer's producer, so the relay can't grind it as it could grind its own event ids (it sees
 * the nonce before it makes the id). The same order stage keeps its nonce, so its size. Without a
 * nonce (the student's own events) from the id.
 */
export function units(e: WorkInput): number {
  const input = e.nonce === "" ? `id:${e.eventId}` : `nonce:${e.nonce}`;
  const u = createHash("sha256").update(input, "utf8").digest().readUInt32BE(0) / 2 ** 32;
  return u < 0.75 ? 0.6 : u < 0.95 ? 1.5 : 5;
}

export function rounds(perUnit: number, e: WorkInput): number {
  return Math.max(1, Math.round(perUnit * units(e)));
}

/** intake: `<event id>:<nonce>`; attempt: `<event id>:<webhook-attempt>`. */
export function proofPassword(kind: ProofKind, e: WorkInput, attempt?: number): string {
  return kind === "intake" ? `${e.eventId}:${e.nonce}` : `${e.eventId}:${attempt}`;
}

/** The proof itself: 16 bytes of PBKDF2, hex. `attempt` (the webhook-attempt number) only for an attempt proof. */
export function computeProof(kind: ProofKind, e: WorkInput, perUnit: number, attempt?: number): Promise<string> {
  if (kind === "attempt" && !(Number.isInteger(attempt) && (attempt as number) >= 1)) {
    return Promise.reject(new Error("an attempt proof needs the attempt number"));
  }
  return new Promise((resolve, reject) =>
    pbkdf2(proofPassword(kind, e, attempt), SALTS[kind], rounds(perUnit, e), PROOF_BYTES, "sha256", (err, key) =>
      err ? reject(err) : resolve(key.toString("hex"))));
}

export const PROOF_PATTERN = /^[0-9a-f]{32}$/;

/**
 * bcryptjs is plain JavaScript: a seal runs on the main thread, not on libuv's pool like PBKDF2
 * (review M-24). At cost 7 one seal holds the event loop for about 10 ms (measured 2026-12-06 on a
 * laptop with Node 26: 24 ms at worst in 20 seals; bcryptjs yields with setImmediate only after
 * 100 ms of work). Only students who moved the database's work to the app tier call
 * POST /v1/seal, and the work pool lets at most 2 run at a time, so it is documented, not moved
 * to a worker thread.
 */
export function computeSeal(eventId: string, cost: number): Promise<string> {
  return bcrypt.hash(eventId, cost);
}

export function checkSeal(eventId: string, seal: string): Promise<boolean> {
  return bcrypt.compare(eventId, seal);
}

/**
 * A fixed pool: at most `size` pieces of work at the same time, the rest wait in order, at most
 * `maxQueue` of them. 2 matches the 2 vCPUs of every allowed instance size, so a process can't
 * buy more work per second than its machine has. (PBKDF2 itself runs on libuv's thread pool,
 * which has 4 threads by default; this pool is what keeps it to 2 at a time.)
 */
export class WorkPool {
  readonly size: number;
  readonly maxQueue: number;
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(size: number = POOL_SIZE, maxQueue: number = MAX_QUEUE) {
    if (!(size >= 1)) throw new Error("WorkPool needs a size of at least 1");
    this.size = size;
    this.maxQueue = maxQueue;
  }

  get stats(): { size: number; active: number; queued: number } {
    return { size: this.size, active: this.active, queued: this.waiting.length };
  }

  /**
   * Runs `fn` when a place is free. Waiting for the place gives up with WaitGivenUp after
   * `maxWaitMs`, when `signal` is aborted, or at once when `maxQueue` are already waiting;
   * work that has started always finishes.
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
      if (this.waiting.length >= this.maxQueue) return reject(new WaitGivenUp(`${this.maxQueue} pieces of work are already waiting`));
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
