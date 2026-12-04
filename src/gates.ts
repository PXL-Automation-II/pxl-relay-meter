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
  readonly ratePerSecond: number;
  readonly burst: number;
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

  /** Takes a token if there is one: 0. Otherwise nothing is taken and it returns the ms until the next one. */
  tryTake(): number {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - this.tokens) / this.ratePerSecond) * 1000);
  }

  /** Waits for a token, first come first served; resolves with the ms waited. */
  take(): Promise<number> {
    const started = this.now();
    const turn = this.tail.then(async () => {
      for (let wait = this.tryTake(); wait > 0; wait = this.tryTake()) {
        await new Promise((r) => setTimeout(r, wait));
      }
    });
    this.tail = turn;
    return turn.then(() => this.now() - started);
  }
}

export class Gates {
  readonly on: boolean;
  numbers: GateNumbers = { ...DEFAULT_GATES };
  events?: RateGate;
  deliveries?: RateGate;

  constructor(on: boolean) {
    this.on = on;
    this.set(DEFAULT_GATES);
  }

  /** New numbers from the services; a gate is only rebuilt when its number changed. */
  set(n: Partial<GateNumbers>): void {
    const ev = valid(n.events_per_s) ?? this.numbers.events_per_s;
    const dl = valid(n.deliveries_per_s) ?? this.numbers.deliveries_per_s;
    if (!this.on) {
      this.numbers = { events_per_s: ev, deliveries_per_s: dl };
      return;
    }
    if (!this.events || ev !== this.numbers.events_per_s) this.events = new RateGate(ev, Math.max(1, ev));
    if (!this.deliveries || dl !== this.numbers.deliveries_per_s) this.deliveries = new RateGate(dl, Math.max(1, dl));
    this.numbers = { events_per_s: ev, deliveries_per_s: dl };
  }

  view(): GateNumbers | "off" {
    return this.on ? this.numbers : "off";
  }
}

function valid(x: unknown): number | undefined {
  return typeof x === "number" && x > 0 && x <= 1000 ? x : undefined;
}
