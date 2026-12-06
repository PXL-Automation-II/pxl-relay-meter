// The speed limits per meter (one meter per machine): events accepted per second and
// deliveries sent per second. The numbers come from the lecturer's services with every budget
// lease (contract section 4); until the first answer the defaults hold. Only a local
// development run (APP_ENV=dev and not on EC2) goes without them.

export const DEFAULT_GATES = { events_per_s: 10, deliveries_per_s: 10 } as const;
export type GateNumbers = { events_per_s: number; deliveries_per_s: number };

/**
 * A token bucket: `ratePerSecond` tokens a second, at most `burst` saved up.
 * take() waits for a token (in order of arrival); tryTake() answers at once.
 */
export class RateGate {
  ratePerSecond: number;
  burst: number;
  private tokens: number;
  private last: number;
  private tail: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(ratePerSecond: number, burst: number, now: () => number = Date.now) {
    if (!(ratePerSecond > 0) || !(burst >= 1)) throw new Error("RateGate needs a rate above 0 and a burst of at least 1");
    this.ratePerSecond = ratePerSecond;
    this.burst = burst;
    this.tokens = burst;
    this.now = now;
    this.last = now();
  }

  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.ratePerSecond);
    this.last = t;
  }

  /**
   * A new rate and burst in place (M-16): the tokens saved so far count at the old rate, and the
   * callers already waiting keep their places, so a change never adds a second full burst.
   */
  setRate(ratePerSecond: number, burst: number): void {
    if (!(ratePerSecond > 0) || !(burst >= 1)) throw new Error("RateGate needs a rate above 0 and a burst of at least 1");
    this.refill();
    this.ratePerSecond = ratePerSecond;
    this.burst = burst;
    this.tokens = Math.min(this.tokens, burst);
  }

  /** Takes a token if there is one: 0. Otherwise nothing is taken and it returns the ms until the next one. */
  tryTake(): number {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - this.tokens) / this.ratePerSecond) * 1000);
  }

  /**
   * Waits for a token, first come first served; resolves with true once it has one. It gives up
   * (false, nothing taken) after `maxWaitMs`, in the queue or at its turn, and when `signal` is
   * aborted; the callers behind it then move up.
   */
  take(o: { maxWaitMs?: number; signal?: AbortSignal } = {}): Promise<boolean> {
    const giveUpAt = o.maxWaitMs === undefined ? Infinity : this.now() + Math.max(0, o.maxWaitMs);
    let gaveUp = false;
    const turn = this.tail.then(async () => {
      for (;;) {
        if (gaveUp || o.signal?.aborted) return false;
        const wait = this.tryTake();
        if (wait === 0) return true;
        if (this.now() + wait > giveUpAt) return false;
        await new Promise((r) => setTimeout(r, wait));
      }
    });
    this.tail = turn.then(() => undefined);
    if (giveUpAt === Infinity && !o.signal) return turn;
    return new Promise<boolean>((resolve) => {
      const quit = () => {
        gaveUp = true;
        done();
        resolve(false);
      };
      const timer = giveUpAt === Infinity ? undefined : setTimeout(quit, giveUpAt - this.now());
      const done = () => {
        clearTimeout(timer);
        o.signal?.removeEventListener("abort", quit);
      };
      o.signal?.addEventListener("abort", quit, { once: true });
      void turn.then((took) => {
        done();
        resolve(took);
      });
    });
  }
}

export class Gates {
  readonly on: boolean;
  numbers: GateNumbers = { ...DEFAULT_GATES };
  events?: RateGate;
  deliveries?: RateGate;

  private readonly onChange?: (from: GateNumbers, to: GateNumbers) => void;

  constructor(on: boolean, onChange?: (from: GateNumbers, to: GateNumbers) => void) {
    this.on = on;
    if (on) {
      this.events = new RateGate(DEFAULT_GATES.events_per_s, Math.max(1, DEFAULT_GATES.events_per_s));
      this.deliveries = new RateGate(DEFAULT_GATES.deliveries_per_s, Math.max(1, DEFAULT_GATES.deliveries_per_s));
    }
    this.onChange = onChange;
  }

  /** New numbers from the services; a changed number changes its gate in place (M-16). */
  set(n: Partial<GateNumbers>): void {
    const ev = valid(n.events_per_s) ?? this.numbers.events_per_s;
    const dl = valid(n.deliveries_per_s) ?? this.numbers.deliveries_per_s;
    const from = this.numbers;
    if (ev === from.events_per_s && dl === from.deliveries_per_s) return;
    if (ev !== from.events_per_s) this.events?.setRate(ev, Math.max(1, ev));
    if (dl !== from.deliveries_per_s) this.deliveries?.setRate(dl, Math.max(1, dl));
    this.numbers = { events_per_s: ev, deliveries_per_s: dl };
    this.onChange?.(from, this.numbers);
  }

  view(): GateNumbers | "off" {
    return this.on ? this.numbers : "off";
  }
}

function valid(x: unknown): number | undefined {
  return typeof x === "number" && x > 0 && x <= 1000 ? x : undefined;
}
