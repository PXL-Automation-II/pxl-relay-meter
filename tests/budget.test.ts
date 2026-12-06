import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BLOCK, Budget, FALLBACK, REFUSED_MS, retryAfterMs, UNREACHABLE_MS } from "../src/budget.ts";
import type { LeaseSetup } from "../src/setup.ts";

function fakeServices(answer: (body: { kind: string; n: number }) => { status: number; body: unknown; headers?: Record<string, string>; raw?: string }) {
  const calls: Array<{ kind: string; n: number; setup?: LeaseSetup; headers: Headers; raw: string; redirect?: string }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    calls.push({ ...body, headers: new Headers(init.headers), raw: init.body as string, redirect: init.redirect });
    const a = answer(body);
    return new Response(a.raw ?? JSON.stringify(a.body), { status: a.status, headers: a.headers });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const base = { servicesUrl: "http://services.test", receiverKey: "key", localAllowance: false };

describe("the budget lease", () => {
  it("leases in blocks of 100, one lease at a time, with the key and the meter version", async () => {
    const s = fakeServices((b) => ({ status: 200, body: { kind: b.kind, granted: b.n, used: 0, limit: 40_000 } }));
    const budget = new Budget({ ...base, fetchImpl: s.fetchImpl });
    const takes = await Promise.all(Array.from({ length: 50 }, () => budget.take("events")));
    expect(takes.every((t) => t.ok)).toBe(true);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ kind: "events", n: BLOCK });
    // The key in its own header, never Authorization (decisions 73, 74); the body's hash for CloudFront.
    expect(s.calls[0]!.headers.get("receiver-key")).toBe("key");
    expect(s.calls[0]!.headers.get("authorization")).toBeNull();
    expect(s.calls[0]!.headers.get("x-amz-content-sha256")).toBe(createHash("sha256").update(s.calls[0]!.raw).digest("hex"));
    expect(s.calls[0]!.redirect).toBe("error");
    expect(s.calls[0]!.headers.get("webhook-relay-meter")).toMatch(/^\d+\.\d+\.\d+/);
    for (let i = 0; i < 40; i++) await budget.take("events");
    await new Promise((r) => setTimeout(r, 0));
    expect(s.calls).toHaveLength(2); // the next block before the stock ran out
  });

  it("refuses when the services grant nothing, and asks again only after a minute", async () => {
    let t = 0;
    const s = fakeServices((b) => ({ status: 200, body: { kind: b.kind, granted: 0, used: 40_000, limit: 40_000 } }));
    const budget = new Budget({ ...base, fetchImpl: s.fetchImpl, now: () => t });
    expect(await budget.take("events")).toEqual({ ok: false, retryAfterS: REFUSED_MS / 1000, reason: "budget" });
    t += 30_000;
    expect(await budget.take("events")).toEqual({ ok: false, retryAfterS: 30, reason: "budget" });
    expect(s.calls).toHaveLength(1);
    t += 30_000;
    await budget.take("events");
    expect(s.calls).toHaveLength(2);
    expect(budget.view().events).toMatchObject({ used: 40_000, limit: 40_000, source: "services" });
  });

  it("grants nothing when the services can't be reached, and asks again after a few seconds", async () => {
    let t = 0;
    let asked = 0;
    const fetchImpl = (async () => {
      asked++;
      throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }) as unknown as typeof fetch;
    const budget = new Budget({ ...base, fetchImpl, now: () => t });
    expect(await budget.take("events")).toEqual({ ok: false, retryAfterS: UNREACHABLE_MS / 1000, reason: "services_unavailable" });
    expect(budget.view().events).toMatchObject({ stock: 0, source: "services", error: expect.stringContaining("ECONNREFUSED") });
    expect((await budget.take("events")).ok).toBe(false);
    expect(asked).toBe(1);
    t += UNREACHABLE_MS;
    await budget.take("events");
    expect(asked).toBe(2);
    // Nor a 5xx or an answer that isn't JSON.
    const bad = new Budget({ ...base, fetchImpl: fakeServices(() => ({ status: 503, body: {} })).fetchImpl });
    expect((await bad.take("attempts")).ok).toBe(false);
  });

  it("falls back to a small allowance in a local development run only", async () => {
    const fetchImpl = (async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }) as unknown as typeof fetch;
    const budget = new Budget({ ...base, localAllowance: true, fetchImpl });
    let n = 0;
    while ((await budget.take("events")).ok) n++;
    expect(n).toBe(FALLBACK.events);
    expect(budget.view().events).toMatchObject({ source: "fallback", error: expect.stringContaining("ECONNREFUSED") });
  });

  it("grants nothing on a refusal by the services (a wrong key): no fallback", async () => {
    const s = fakeServices(() => ({ status: 401, body: { error: "unknown key" } }));
    const budget = new Budget({ ...base, fetchImpl: s.fetchImpl });
    expect((await budget.take("attempts")).ok).toBe(false);
    expect(budget.view().attempts.error).toContain("401");
  });

  it("hands the speed limits and the minimum version from the answer on", async () => {
    const seen: unknown[] = [];
    const s = fakeServices((b) => ({ status: 200, body: { kind: b.kind, granted: 100, gates: { events_per_s: 5, deliveries_per_s: 8 }, min_version: "0.4.0" } }));
    const budget = new Budget({ ...base, fetchImpl: s.fetchImpl, onAnswer: (a) => seen.push(a.gates) });
    await budget.take("events");
    expect(seen).toEqual([{ events_per_s: 5, deliveries_per_s: 8 }]);
    expect(budget.minVersion).toBe("0.4.0");
  });

  it("sends the meter's setup with every lease (contract 0.4.2)", async () => {
    const setup: LeaseSetup = { meter_version: "0.4.2", app_env: "prod", on_aws: true, gates: true, arch: "arm64", env_flags: [] };
    const s = fakeServices((b) => ({ status: 200, body: { kind: b.kind, granted: b.n } }));
    const budget = new Budget({ ...base, fetchImpl: s.fetchImpl, setup: () => setup });
    await budget.take("attempts");
    expect(s.calls[0]!.setup).toEqual(setup);
    // The services' answer to a setup they refuse: 403 with a reason, nothing granted.
    const no = new Budget({ ...base, setup: () => ({ ...setup, app_env: "dev" }),
      fetchImpl: fakeServices(() => ({ status: 403, body: { error: "app_env is dev" } })).fetchImpl });
    expect(await no.take("events")).toMatchObject({ ok: false, reason: "services_unavailable", retryAfterS: 60 });
    expect(no.view().events.error).toContain("app_env is dev");
  });

  it("survives a malformed lease answer, also in a background refill: no unhandled rejection (M-12)", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const raw of ["null", "[]", "7", '"x"', "{}"]) {
        const b = new Budget({ ...base, fetchImpl: fakeServices(() => ({ status: 200, body: null, raw })).fetchImpl });
        expect((await b.take("events")).ok, raw).toBe(false);
      }
      // The first lease grants 15 (below REFILL_BELOW), the background refill gets "null".
      let n = 0;
      const b2 = new Budget({ ...base, fetchImpl: fakeServices((b) => ({ status: 200, body: null, raw: n++ === 0 ? JSON.stringify({ kind: b.kind, granted: 15 }) : "null" })).fetchImpl });
      expect((await b2.take("events")).ok).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(n).toBe(2);
      expect(b2.view().events.error).toMatch(/not a lease answer/);
      // A throwing onAnswer is caught too.
      const b3 = new Budget({ ...base, onAnswer: () => { throw new Error("boom"); }, fetchImpl: fakeServices((b) => ({ status: 200, body: { kind: b.kind, granted: 5 } })).fetchImpl });
      expect(await b3.take("events")).toMatchObject({ ok: false, reason: "services_unavailable" });
      expect(b3.view().events.error).toMatch(/boom/);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it("tells a WAF or kill-switch 401/429 apart from a used-up budget, and honours Retry-After (M-14)", async () => {
    let t = 0;
    const waf = fakeServices(() => ({ status: 429, body: { message: "Too many requests" }, headers: { "retry-after": "120" } }));
    const b = new Budget({ ...base, fetchImpl: waf.fetchImpl, now: () => t });
    expect(await b.take("events")).toEqual({ ok: false, retryAfterS: 120, reason: "services_unavailable" });
    t += 61_000;
    expect((await b.take("events")).ok).toBe(false);
    expect(waf.calls).toHaveLength(1); // still inside the 120 s
    const denied = new Budget({ ...base, fetchImpl: fakeServices(() => ({ status: 401, body: {} })).fetchImpl });
    expect(await denied.take("attempts")).toMatchObject({ ok: false, reason: "services_unavailable" });
    expect(retryAfterMs("5", 0)).toBe(5000);
    expect(retryAfterMs("999999", 0)).toBe(900_000);
    expect(retryAfterMs(new Date(30_000).toUTCString(), 0)).toBe(30_000);
    expect(retryAfterMs("soon", 0)).toBeUndefined();
    expect(retryAfterMs(null, 0)).toBeUndefined();
  });

  it("reads refused and min_version_from: outdated only once min_version takes effect (M-14)", async () => {
    let t = Date.parse("2027-01-10T00:00:00Z");
    const s = fakeServices((b) => ({ status: 200, body: { kind: b.kind, granted: 100, min_version: "9.0.0", min_version_from: "2027-01-11T00:00:00Z" } }));
    const b = new Budget({ ...base, fetchImpl: s.fetchImpl, now: () => t });
    await b.take("events");
    expect(b.minVersionFrom).toBe("2027-01-11T00:00:00Z");
    expect(b.outdated()).toBe(false);
    t = Date.parse("2027-01-11T00:00:01Z");
    expect(b.outdated()).toBe(true);
    const old = new Budget({ ...base, fetchImpl: fakeServices((x) => ({ status: 200, body: { kind: x.kind, granted: 0, refused: "meter 0.4.2 is below 9.0.0" } })).fetchImpl });
    expect(await old.take("events")).toMatchObject({ ok: false, reason: "services_unavailable" });
    expect(old.view().events.error).toBe("meter 0.4.2 is below 9.0.0");
  });

  it("lets a burst beyond one block wait for the next lease instead of answering budget (M-14)", async () => {
    const s = fakeServices((b) => ({ status: 200, body: { kind: b.kind, granted: b.n } }));
    const budget = new Budget({ ...base, fetchImpl: s.fetchImpl });
    const takes = await Promise.all(Array.from({ length: 150 }, () => budget.take("events")));
    expect(takes.filter((t) => t.ok)).toHaveLength(150);
    expect(s.calls).toHaveLength(2);
  });

  it("reads at most 64 KB of a services answer", async () => {
    const huge = JSON.stringify({ kind: "events", granted: 100, pad: "x".repeat(200_000) });
    const b = new Budget({ ...base, fetchImpl: fakeServices(() => ({ status: 200, body: null, raw: huge })).fetchImpl });
    expect(await b.take("events")).toMatchObject({ ok: false, reason: "services_unavailable" });
    expect(b.view().events.error).toMatch(/not JSON/);
  });
});
