import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config.ts";
import { asciiJson, ENV_FLAG_NAMES, MAX_HEADER_BYTES, MAX_REPORT_BYTES, MAX_SERVICES, Setup } from "../src/setup.ts";

describe("asciiJson (M-04)", () => {
  it("escapes everything outside printable ASCII and stays the same JSON value", () => {
    const v = { a: "café ✓ 😀", b: "tab\there", c: "\u007f\u0080\u00ff", d: [1, null, true] };
    const s = asciiJson(v);
    expect(s).toMatch(/^[\x20-\x7e]*$/);
    expect(JSON.parse(s)).toEqual(v);
    expect(asciiJson("\ud800")).toBe('"\\ud800"'); // a lone surrogate, as JSON.stringify escapes it
  });
});

describe("the setup header's size (M-05, contract 0.4.2)", () => {
  it("fits 8 services at the per-service limit with the meter's own part at its largest", () => {
    // Every variable set (only possible in a local development run), the longest target, odd gate numbers.
    const env: Record<string, string> = { APP_ENV: "dev", ALLOWED_PRIVATE_TARGET: "[fd12:3456:789a:bcde:f012:3456:789a:bcde]:65535" };
    for (const n of ENV_FLAG_NAMES) env[n] = "1";
    const c = readConfig(env, "https://services.example");
    c.appEnv = "x".repeat(16);
    const setup = new Setup(c, { instanceType: "c7gn.metal-48xlarge", onAws: true, arch: "arm64" }, crypto.randomUUID(),
      () => ({ events_per_s: 0.12345678901234568, deliveries_per_s: 999.9999999999999 }));
    // The settings as large as allowed, the service names as long as allowed.
    for (let i = 0; i < MAX_SERVICES; i++) {
      const name = `${i}`.padEnd(32, "s");
      const filler = "y".repeat(MAX_REPORT_BYTES - asciiJson({ x: "" }).length);
      expect(setup.put(name, { x: filler }), name).toBeUndefined();
    }
    const value = setup.headerValue();
    expect(value.length).toBeLessThanOrEqual(MAX_HEADER_BYTES);
    expect(JSON.parse(value).services_cut).toBeUndefined();
  });

  it("the relay's own reports fit easily (services/api and services/deliverer main.ts)", () => {
    const deliverer = {
      APP_ENV: "prod", BUILD_VERSION: "0123456789abcdef0123456789abcdef01234567", WORKER_CONCURRENCY: 16, DB_POOL_SIZE: 10,
      DELIVERY_TIMEOUT_MS: 10_000, ENDPOINT_CACHE_TTL_S: 60, RETRY_SCHEDULE_SCALE: 0.001, HEAP_LIMIT_MB: 80,
    };
    const api = { APP_ENV: "prod", BUILD_VERSION: "0123456789abcdef0123456789abcdef01234567", DB_POOL_SIZE: 10, LINKCHECK_TIMEOUT_MS: 30_000, LINKCHECK_FAIL_MODE: "closed" };
    expect(asciiJson(deliverer).length).toBeLessThan(MAX_REPORT_BYTES * 0.75);
    expect(asciiJson(api).length).toBeLessThan(MAX_REPORT_BYTES * 0.75);
  });

  it("builds the header again only after a change", () => {
    let gates = { events_per_s: 10, deliveries_per_s: 10 };
    const setup = new Setup(readConfig({ APP_ENV: "dev" }, "https://s.example"), { instanceType: "unknown", onAws: false, arch: "x64" }, "b", () => gates);
    const first = setup.headerValue();
    expect(setup.headerValue()).toBe(first);
    setup.put("api", { A: 1 });
    const second = setup.headerValue();
    expect(JSON.parse(second).services).toEqual({ api: { A: 1 } });
    gates = { events_per_s: 3, deliveries_per_s: 10 };
    expect(JSON.parse(setup.headerValue()).gates).toEqual(gates);
  });
});
