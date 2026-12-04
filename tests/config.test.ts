import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config.ts";

describe("DELIVERY_TIMEOUT_MS", () => {
  it("is 10000 when unset, as SPEC section 10 gives it", () => {
    expect(readConfig({}).deliveryTimeoutMs).toBe(10_000);
    expect(readConfig({ DELIVERY_TIMEOUT_MS: " " }).deliveryTimeoutMs).toBe(10_000);
  });

  it("takes a whole number from 100 to 10000, the deliverer's range", () => {
    expect(readConfig({ DELIVERY_TIMEOUT_MS: "100" }).deliveryTimeoutMs).toBe(100);
    expect(readConfig({ DELIVERY_TIMEOUT_MS: "2500" }).deliveryTimeoutMs).toBe(2500);
    expect(readConfig({ DELIVERY_TIMEOUT_MS: "10000" }).deliveryTimeoutMs).toBe(10_000);
  });

  it("refuses anything else at startup", () => {
    for (const v of ["99", "10001", "60000", "0", "-1", "1e4", "2500.5", "ten", "0x2710"]) {
      expect(() => readConfig({ DELIVERY_TIMEOUT_MS: v }), v).toThrow(/DELIVERY_TIMEOUT_MS must be a whole number from 100 to 10000/);
    }
  });
});
