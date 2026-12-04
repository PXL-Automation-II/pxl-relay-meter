import { pbkdf2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkSeal, computeProof, computeSeal, rounds, units, WorkPool } from "../src/work.ts";

describe("the work", () => {
  it("sizes each message from its id: 75% small, 20% medium, 5% large, 1 unit on average", () => {
    const us = Array.from({ length: 20_000 }, (_, i) => units(`evt_${i}`));
    const share = (u: number) => us.filter((x) => x === u).length / us.length;
    expect(share(0.6)).toBeCloseTo(0.75, 1);
    expect(share(1.5)).toBeCloseTo(0.2, 1);
    expect(share(5)).toBeCloseTo(0.05, 1);
    expect(us.reduce((a, b) => a + b, 0) / us.length).toBeCloseTo(1.0, 1);
    expect(units("evt_7")).toBe(units("evt_7"));
  });

  it("makes proofs anyone can recalculate: PBKDF2-SHA256, 16 bytes, hex", async () => {
    const id = "evt_abc";
    const p = await computeProof("intake", id, "n0nce", 1000);
    expect(p).toBe(pbkdf2Sync(`${id}:n0nce`, "pxl-relay/intake/v1", rounds(1000, id), 16, "sha256").toString("hex"));
    expect(await computeProof("intake", id, "other", 1000)).not.toBe(p);
    const a = await computeProof("attempt", id, 2, 1000);
    expect(a).toBe(pbkdf2Sync(`${id}:2`, "pxl-relay/attempt/v1", rounds(1000, id), 16, "sha256").toString("hex"));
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
