import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { computeProof, PROOF_PATTERN, ROUNDS_BY_ARCH, rounds, SALTS, units } from "../src/work.ts";

// Review S-P-22: one fixed vector shared with the lecturer's services, whose proof checker is
// tested against the same file. A change to the formula, the salts, the sizing or the rounds per
// unit breaks both tests at once instead of only the live checks.
interface Vector {
  event_id: string;
  nonce: string;
  units: number;
  rounds_per_unit: number;
  rounds: number;
  attempt: number;
  intake_proof: string;
  attempt_proof: string;
}
const golden = JSON.parse(readFileSync(new URL("./golden-proofs.json", import.meta.url), "utf8")) as {
  salts: typeof SALTS;
  vectors: Vector[];
};

describe("the golden proof vectors (S-P-22)", () => {
  it("use the meter's salts and both architectures' rounds per unit", () => {
    expect(golden.salts).toEqual(SALTS);
    expect(new Set(golden.vectors.map((v) => v.rounds_per_unit))).toEqual(new Set([ROUNDS_BY_ARCH.x64.intake, ROUNDS_BY_ARCH.arm64.intake]));
    expect(ROUNDS_BY_ARCH.x64.attempt).toBe(ROUNDS_BY_ARCH.x64.intake);
    expect(ROUNDS_BY_ARCH.arm64.attempt).toBe(ROUNDS_BY_ARCH.arm64.intake);
  });

  for (const v of golden.vectors) {
    it(`${v.event_id} / "${v.nonce}" at ${v.rounds_per_unit} rounds per unit`, async () => {
      const e = { eventId: v.event_id, nonce: v.nonce };
      expect(units(e)).toBe(v.units);
      expect(rounds(v.rounds_per_unit, e)).toBe(v.rounds);
      const intake = await computeProof("intake", e, v.rounds_per_unit);
      const attempt = await computeProof("attempt", e, v.rounds_per_unit, v.attempt);
      expect(intake).toMatch(PROOF_PATTERN);
      expect(intake).toBe(v.intake_proof);
      expect(attempt).toBe(v.attempt_proof);
    });
  }
});
