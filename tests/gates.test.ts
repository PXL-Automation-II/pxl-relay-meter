import { describe, expect, it } from "vitest";
import { RateGate } from "../src/gates.ts";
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
