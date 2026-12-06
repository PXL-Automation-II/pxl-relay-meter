import { describe, expect, it } from "vitest";
import { addressAllowed, classifyAddress, isLoopback } from "../src/addresses.ts";

describe("address classes (M-18, M-30)", () => {
  it("allows public addresses everywhere", () => {
    for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808"]) {
      expect(classifyAddress(a), a).toBe("public");
      expect(addressAllowed(a, "public"), a).toBe(true);
    }
  });

  it("keeps private ranges and loopback for the one target, loopback also for a local development run", () => {
    for (const a of ["10.1.2.3", "172.31.0.1", "192.168.0.1", "100.64.0.1", "127.0.0.1", "::1", "fd00::5", "::ffff:10.0.0.1", "::ffff:7f00:1"]) {
      expect(classifyAddress(a), a).toBe("private");
      expect(addressAllowed(a, "public"), a).toBe(false);
      expect(addressAllowed(a, "private"), a).toBe(true);
    }
    expect(addressAllowed("127.0.0.1", "loopback")).toBe(true);
    expect(addressAllowed("::1", "loopback")).toBe(true);
    expect(addressAllowed("10.0.0.1", "loopback")).toBe(false);
    expect(isLoopback("::ffff:127.0.0.1")).toBe(true);
  });

  it("blocks link-local, the metadata service and reserved ranges, whatever the reach", () => {
    for (const a of ["169.254.169.254", "fd00:ec2::254", "fe80::1", "0.0.0.0", "::", "224.0.0.1", "255.255.255.255", "192.0.2.1", "not an ip",
      "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe"]) {
      expect(classifyAddress(a), a).toBe("blocked");
      for (const reach of ["public", "private", "loopback"] as const) expect(addressAllowed(a, reach), `${a} ${reach}`).toBe(false);
    }
  });

  it("blocks IPv6 forms with an IPv4 address inside that the meter doesn't translate (the review's probe)", () => {
    // Before 0.4.2 these were all "public": ::7f00:1 and ::ffff:0:7f00:1 stand for 127.0.0.1.
    for (const a of ["::7f00:1", "::127.0.0.1", "::ffff:0:7f00:1", "64:ff9b:1::a9fe:a9fe", "fec0::1", "2002:7f00:1::", "2001:0:4136:e378::1", "192.88.99.1"]) {
      expect(classifyAddress(a), a).toBe("blocked");
      expect(addressAllowed(a, "private"), a).toBe(false);
    }
  });
});
