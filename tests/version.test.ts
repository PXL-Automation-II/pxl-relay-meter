import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compareVersions, METER_VERSION } from "../src/version.ts";

describe("the version (M-27)", () => {
  it("is the same in package.json and src/version.ts", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(pkg.version).toBe(METER_VERSION);
  });

  it("compares by semver precedence", () => {
    const ordered = ["0.3.0", "0.3.10", "0.4.0", "0.4.1-alpha", "0.4.1-alpha.1", "0.4.1-alpha.beta", "0.4.1-beta.2", "0.4.1-beta.11", "0.4.1-rc.1", "0.4.1", "0.10.0", "1.0.0"];
    for (let i = 0; i < ordered.length; i++) {
      for (let j = 0; j < ordered.length; j++) {
        expect(compareVersions(ordered[i]!, ordered[j]!), `${ordered[i]} vs ${ordered[j]}`).toBe(Math.sign(i - j));
      }
    }
    expect(compareVersions("0.4.1+build.5", "0.4.1")).toBe(0);
    expect(compareVersions("0.4", "0.4.0")).toBe(0);
  });
});

describe("signing.ts (M-29)", () => {
  it("is byte for byte the copy in pxl-relay-dev packages/client/src/signing.ts: change both together", () => {
    // The SHA-256 of both files at meter 0.4.2 (LF line ends, as .gitattributes keeps them).
    const text = readFileSync(new URL("../src/signing.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    expect(createHash("sha256").update(text).digest("hex")).toBe("09c1e7285c7eece4afab5ff9c2f6d6fce5a2cec137ce7ba7de77282e6f3fb52c");
  });
});
