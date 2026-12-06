import { describe, expect, it } from "vitest";
import { Gates, RateGate } from "../src/gates.ts";
import { WaitGivenUp, WorkPool } from "../src/work.ts";

describe("the speed limit's queue", () => {
  it("serves in order of arrival", async () => {
    const gate = new RateGate(50, 1);
    const order: number[] = [];
    await Promise.all([0, 1, 2].map(async (n) => {
      expect(await gate.take()).toBe(true);
      order.push(n);
    }));
    expect(order).toEqual([0, 1, 2]);
  });

  it("gives up after maxWaitMs, while still in the queue, without taking a token", async () => {
    const gate = new RateGate(2, 1); // a token every 500 ms
    expect(await gate.take()).toBe(true);
    const slow = gate.take(); // its turn: after 500 ms
    const started = Date.now();
    expect(await gate.take({ maxWaitMs: 100 })).toBe(false); // behind `slow`, gives up in the queue
    expect(Date.now() - started).toBeLessThan(400);
    expect(await slow).toBe(true);
    // The one that gave up took nothing: the next token is 500 ms after the last one taken.
    expect(await gate.take({ maxWaitMs: 600 })).toBe(true);
  });

  it("gives up at once when its token would come too late", async () => {
    const gate = new RateGate(1, 1);
    expect(await gate.take()).toBe(true);
    const started = Date.now();
    expect(await gate.take({ maxWaitMs: 200 })).toBe(false);
    expect(Date.now() - started).toBeLessThan(150);
  });

  it("gives up when the caller has gone", async () => {
    const gate = new RateGate(1, 1);
    expect(await gate.take()).toBe(true);
    const gone = new AbortController();
    const t = gate.take({ signal: gone.signal });
    gone.abort();
    expect(await t).toBe(false);
  });
});

describe("the work pool's queue", () => {
  const hold = (ms: number) => () => new Promise<string>((r) => setTimeout(() => r("done"), ms));

  it("gives up waiting for a place after maxWaitMs; the work behind it moves up", async () => {
    const pool = new WorkPool(1);
    const first = pool.run(hold(300));
    const late = pool.run(hold(1), { maxWaitMs: 50 });
    const third = pool.run(hold(1));
    await expect(late).rejects.toBeInstanceOf(WaitGivenUp);
    expect(pool.stats.queued).toBe(1);
    expect(await first).toBe("done");
    expect(await third).toBe("done");
    expect(pool.stats).toEqual({ size: 1, active: 0, queued: 0 });
  });

  it("gives up when the caller has gone, and never runs that work", async () => {
    const pool = new WorkPool(1);
    const first = pool.run(hold(100));
    const gone = new AbortController();
    let ran = false;
    const w = pool.run(async () => (ran = true), { signal: gone.signal });
    gone.abort();
    await expect(w).rejects.toBeInstanceOf(WaitGivenUp);
    await first;
    expect(ran).toBe(false);
    expect(pool.stats).toEqual({ size: 1, active: 0, queued: 0 });
  });

  it("runs work that gets a place in time", async () => {
    const pool = new WorkPool(1);
    const first = pool.run(hold(20));
    expect(await pool.run(hold(1), { maxWaitMs: 1000 })).toBe("done");
    await first;
  });
});

describe("a change of the speed limits (M-16)", () => {
  it("changes the rate in place: no second full burst, waiters keep their places", () => {
    let t = 0;
    const gate = new RateGate(10, 10, () => t);
    for (let i = 0; i < 10; i++) expect(gate.tryTake()).toBe(0); // the burst used up
    gate.setRate(20, 20);
    expect(gate.tryTake()).toBeGreaterThan(0); // nothing saved up: no new burst
    t += 100; // 100 ms at the new rate: 2 tokens
    expect(gate.tryTake()).toBe(0);
    expect(gate.tryTake()).toBe(0);
    expect(gate.tryTake()).toBeGreaterThan(0);
    // A lower burst cuts what was saved.
    t += 10_000;
    gate.setRate(2, 2);
    expect([gate.tryTake(), gate.tryTake(), gate.tryTake() > 0]).toEqual([0, 0, true]);
  });

  it("keeps the same gate objects when the services send new numbers, and reports the change", () => {
    const changes: unknown[] = [];
    const g = new Gates(true, (from, to) => changes.push({ from, to }));
    const events = g.events;
    g.set({ events_per_s: 3 });
    g.set({ events_per_s: 3 }); // unchanged: nothing reported
    expect(g.events).toBe(events);
    expect(g.events!.ratePerSecond).toBe(3);
    expect(changes).toEqual([{ from: { events_per_s: 10, deliveries_per_s: 10 }, to: { events_per_s: 3, deliveries_per_s: 10 } }]);
    const off = new Gates(false);
    off.set({ deliveries_per_s: 4 });
    expect(off.view()).toBe("off");
    expect(off.deliveries).toBeUndefined();
  });
});

describe("the work pool's bound (M-06)", () => {
  it("refuses at once when maxQueue pieces already wait", async () => {
    const pool = new WorkPool(1, 2);
    const hold = () => new Promise<string>((r) => setTimeout(() => r("done"), 50));
    const running = [pool.run(hold), pool.run(hold), pool.run(hold)];
    const started = Date.now();
    await expect(pool.run(hold)).rejects.toThrow(/2 pieces of work are already waiting/);
    expect(Date.now() - started).toBeLessThan(40);
    expect(await Promise.all(running)).toEqual(["done", "done", "done"]);
  });
});
