import { createHash, pbkdf2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkSeal, computeProof, computeSeal, rounds, roundsFor, ROUNDS_BY_ARCH, SEAL_COST, units, WorkPool } from "../src/work.ts";

describe("the work", () => {
  it("sizes each event from its nonce, or its id without one: 75% small, 20% medium, 5% large, 1 unit on average", () => {
    for (const make of [(i: number) => ({ eventId: "evt_same", nonce: `n${i}` }), (i: number) => ({ eventId: `evt_${i}`, nonce: "" })]) {
      const us = Array.from({ length: 20_000 }, (_, i) => units(make(i)));
      const share = (u: number) => us.filter((x) => x === u).length / us.length;
      expect(share(0.6)).toBeCloseTo(0.75, 1);
      expect(share(1.5)).toBeCloseTo(0.2, 1);
      expect(share(5)).toBeCloseTo(0.05, 1);
      expect(us.reduce((a, b) => a + b, 0) / us.length).toBeCloseTo(1.0, 1);
    }
  });

  it("takes the size from sha256 of 'nonce:<nonce>' or 'id:<event id>', as the lecturer's services do", () => {
    const bucket = (s: string) => {
      const u = createHash("sha256").update(s).digest().readUInt32BE(0) / 2 ** 32;
      return u < 0.75 ? 0.6 : u < 0.95 ? 1.5 : 5;
    };
    for (let i = 0; i < 200; i++) {
      expect(units({ eventId: `evt_${i}`, nonce: `nc${i}` })).toBe(bucket(`nonce:nc${i}`));
      expect(units({ eventId: `evt_${i}`, nonce: "" })).toBe(bucket(`id:evt_${i}`));
    }
  });

  it("can't be ground with event ids: with a nonce, every id gets the same size", () => {
    const sizes = new Set(Array.from({ length: 500 }, (_, i) => units({ eventId: `evt_${i}`, nonce: "producer-nonce-1" })));
    expect(sizes.size).toBe(1);
  });

  it("makes proofs anyone can recalculate: PBKDF2-SHA256, 16 bytes, hex", async () => {
    const e = { eventId: "evt_abc", nonce: "n0nce" };
    const p = await computeProof("intake", e, 1000);
    expect(p).toBe(pbkdf2Sync("evt_abc:n0nce", "pxl-relay/intake/v2", rounds(1000, e), 16, "sha256").toString("hex"));
    expect(await computeProof("intake", { ...e, nonce: "other" }, 1000)).not.toBe(p);
    // The attempt: password "<id>:<webhook-attempt>", the event's size (from its nonce).
    const a = await computeProof("attempt", e, 1000, 2);
    expect(a).toBe(pbkdf2Sync("evt_abc:2", "pxl-relay/attempt/v2", rounds(1000, e), 16, "sha256").toString("hex"));
    await expect(computeProof("attempt", e, 1000)).rejects.toThrow(/attempt number/);
  });

  it("seals with bcrypt, checkable by anyone", async () => {
    const s = await computeSeal("evt_1", 4);
    expect(s).toMatch(/^\$2[aby]\$04\$/);
    expect(await checkSeal("evt_1", s)).toBe(true);
    expect(await checkSeal("evt_2", s)).toBe(false);
  });

  it("runs at most 2 pieces of work at the same time", async () => {
    const pool = new WorkPool(2);
    let running = 0;
    let most = 0;
    await Promise.all(Array.from({ length: 8 }, () => pool.run(async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
    })));
    expect(most).toBe(2);
    expect(pool.stats).toEqual({ size: 2, active: 0, queued: 0 });
  });
});

describe("the calibrated numbers", () => {
  it("give ARM about 3.65 times the rounds of x86, so a unit costs about the same time on both", () => {
    expect(roundsFor("x64")).toEqual({ intake: 150_000, attempt: 150_000 });
    expect(roundsFor("arm64")).toEqual({ intake: 548_000, attempt: 548_000 });
    expect(roundsFor("ia32")).toBe(ROUNDS_BY_ARCH.x64);
    expect(SEAL_COST).toBe(7);
  });
});
