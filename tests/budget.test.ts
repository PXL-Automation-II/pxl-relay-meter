import { describe, expect, it } from "vitest";
import { BLOCK, Budget, FALLBACK, REFUSED_MS } from "../src/budget.ts";

function fakeServices(answer: (body: { kind: string; n: number }) => { status: number; body: unknown }) {
  const calls: Array<{ kind: string; n: number; headers: Headers }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    calls.push({ ...body, headers: new Headers(init.headers) });
    const a = answer(body);
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const base = { servicesUrl: "http://services.test", receiverKey: "key" };

describe("the budget lease", () => {
  it("leases in blocks of 100, one lease at a time, with the key and the meter version", async () => {
    const s = fakeServices((b) => ({ status: 200, body: { kind: b.kind, granted: b.n, used: 0, limit: 40_000 } }));
    const budget = new Budget({ ...base, fetchImpl: s.fetchImpl });
    const takes = await Promise.all(Array.from({ length: 50 }, () => budget.take("events")));
    expect(takes.every((t) => t.ok)).toBe(true);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ kind: "events", n: BLOCK });
    expect(s.calls[0]!.headers.get("authorization")).toBe("Bearer key");
    expect(s.calls[0]!.headers.get("webhook-relay-meter")).toMatch(/^\d+\.\d+\.\d+/);
    for (let i = 0; i < 40; i++) await budget.take("events");
    await new Promise((r) => setTimeout(r, 0));
    expect(s.calls).toHaveLength(2); // the next block before the stock ran out
  });

  it("refuses when the services grant nothing, and asks again only after a minute", async () => {
    let t = 0;
    const s = fakeServices((b) => ({ status: 200, body: { kind: b.kind, granted: 0, used: 40_000, limit: 40_000 } }));
    const budget = new Budget({ ...base, fetchImpl: s.fetchImpl, now: () => t });
    expect(await budget.take("events")).toEqual({ ok: false, retryAfterS: REFUSED_MS / 1000 });
    t += 30_000;
    expect(await budget.take("events")).toEqual({ ok: false, retryAfterS: 30 });
    expect(s.calls).toHaveLength(1);
    t += 30_000;
    await budget.take("events");
    expect(s.calls).toHaveLength(2);
    expect(budget.view().events).toMatchObject({ used: 40_000, limit: 40_000, source: "services" });
  });

  it("falls back to a small allowance when the services can't be reached", async () => {
    const fetchImpl = (async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }) as unknown as typeof fetch;
    const budget = new Budget({ ...base, fetchImpl });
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
});
