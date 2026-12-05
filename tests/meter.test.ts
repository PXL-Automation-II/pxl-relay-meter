import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { readConfig } from "../src/config.ts";
import { createMeter, type Meter } from "../src/meter.ts";
import { verify } from "../src/signing.ts";
import { checkSeal, computeProof, computeSeal, SEAL_COST } from "../src/work.ts";

const ROUNDS = { intake: 500, attempt: 500 };
const open: Server[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function listen(s: Server): Promise<number> {
  open.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
}

/** The lecturer's services: grants what `grant` says per kind. */
async function services(grant: Record<string, number>, gates?: object) {
  const leases: string[] = [];
  const port = await listen(createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { kind, n } = JSON.parse(body);
      leases.push(kind);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ kind, granted: Math.min(n, grant[kind] ?? n), used: 0, limit: 40_000, window_hours: 24, gates }));
    });
  }));
  return { url: `http://127.0.0.1:${port}`, leases };
}

/** A test receiver that keeps what it got. */
async function receiver(status = 200) {
  const got: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
  const port = await listen(createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      got.push({ headers: req.headers, body });
      res.writeHead(status, { "retry-after": "7" });
      res.end("thanks");
    });
  }));
  return { port, got };
}

type Call = (method: string, path: string, body?: unknown, signal?: AbortSignal) => Promise<{ status: number; body: any }>;

async function meter(env: Record<string, string>, instanceType = "t3.small", preSendLimitMs?: number): Promise<{ m: Meter; call: Call }> {
  const m = await createMeter({
    config: readConfig({ APP_ENV: "prod", ...env }), roundsPerUnit: ROUNDS, sealCost: 4, instanceType, preSendLimitMs,
  });
  const port = await listen(m.server);
  const call = async (method: string, path: string, body?: unknown, signal?: AbortSignal) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal,
    });
    return { status: res.status, body: await res.json() };
  };
  return { m, call };
}

const event = async (id = "evt_1") => ({
  event_id: id, event_type: "order.created", accepted_at: "2027-01-11T08:00:00.000Z", payload: { order: 1 },
  request_number: 1, is_replay: false, secret: "whsec_dGVzdHNlY3JldHRlc3RzZWNyZXQ=",
  intake_proof: await computeProof("intake", id, "n", ROUNDS.intake), seal: await computeSeal(id, SEAL_COST),
});

describe("intake", () => {
  it("answers with the intake proof for this event and nonce", async () => {
    const s = await services({});
    const { call } = await meter({ SERVICES_URL: s.url, RECEIVER_KEY: "k" });
    const r = await call("POST", "/v1/intake", { event_id: "evt_1", nonce: "abc" });
    expect(r.status).toBe(200);
    expect(r.body.proof).toBe(await computeProof("intake", "evt_1", "abc", ROUNDS.intake));
    expect(r.body.waited_ms).toBeGreaterThanOrEqual(0);
    expect(s.leases).toContain("events");
  });

  it("refuses above the speed limit (rate) and when the budget is used up (budget)", async () => {
    const s = await services({}, { events_per_s: 3 });
    const { call } = await meter({ SERVICES_URL: s.url, RECEIVER_KEY: "k" });
    const rs = [];
    for (let i = 0; i < 15; i++) rs.push(await call("POST", "/v1/intake", { event_id: `evt_${i}` }));
    expect(rs.filter((r) => r.status === 429 && r.body.reason === "rate").length).toBeGreaterThan(0);

    const none = await services({ events: 0 });
    const { call: call2 } = await meter({ SERVICES_URL: none.url, RECEIVER_KEY: "k" });
    const r = await call2("POST", "/v1/intake", { event_id: "evt_1" });
    expect(r).toMatchObject({ status: 429, body: { reason: "budget", retry_after_s: 60 } });
  });

  it("refuses a bad body with 400", async () => {
    const { call } = await meter({});
    expect((await call("POST", "/v1/intake", { nonce: "x" })).status).toBe(400);
    expect((await call("POST", "/v1/nothing", {})).status).toBe(404);
  });
});

describe("send", () => {
  it("delivers to the allowed test receiver, signed, with both proofs, the seal and the meter version", async () => {
    const rcv = await receiver();
    const s = await services({});
    const { call } = await meter({ SERVICES_URL: s.url, RECEIVER_KEY: "k", ALLOWED_PRIVATE_TARGET: `127.0.0.1:${rcv.port}` });
    const e = await event();
    const r = await call("POST", "/v1/send", { ...e, url: `http://127.0.0.1:${rcv.port}/hook`, request_number: 3 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 200, retry_after: "7", body_start: "thanks" });
    expect(r.body.duration_ms).toBeGreaterThanOrEqual(0);
    const { headers, body } = rcv.got[0]!;
    expect(JSON.parse(body)).toEqual({ id: "evt_1", type: "order.created", timestamp: e.accepted_at, data: { order: 1 } });
    expect(verify(e.secret, { id: "evt_1", timestamp: headers["webhook-timestamp"] as string, signature: headers["webhook-signature"] as string }, body)).toBe(true);
    expect(headers["webhook-attempt"]).toBe("3");
    expect(headers["webhook-relay-intake-proof"]).toBe(e.intake_proof);
    expect(headers["webhook-relay-attempt-proof"]).toBe(await computeProof("attempt", "evt_1", 3, ROUNDS.attempt));
    expect(await checkSeal("evt_1", headers["webhook-relay-seal"] as string)).toBe(true);
    expect(headers["webhook-relay-meter"]).toMatch(/^\d+\.\d+\.\d+/);
    expect(JSON.parse(headers["webhook-relay-setup"] as string)).toMatchObject({ instance_type: "t3.small", settings: { ALLOWED_PRIVATE_TARGET: `127.0.0.1:${rcv.port}` } });
  });

  it("never sends to another internal address", async () => {
    const rcv = await receiver();
    const { call } = await meter({ ALLOWED_PRIVATE_TARGET: "127.0.0.1:1" });
    const r = await call("POST", "/v1/send", { ...(await event()), url: `http://127.0.0.1:${rcv.port}/hook` });
    expect(r.body).toMatchObject({ blocked_address: "127.0.0.1" });
    expect(rcv.got).toHaveLength(0);
    const meta = await call("POST", "/v1/send", { ...(await event()), url: "http://169.254.169.254/latest/meta-data" });
    expect(meta.body).toMatchObject({ blocked_address: "169.254.169.254" });
  });

  it("keeps deliveries to the lecturer's receivers inside their allowance: nothing is sent", async () => {
    const s = await services({ receiver: 0 });
    const { m, call } = await meter({ SERVICES_URL: s.url, RECEIVER_KEY: "k" });
    const r = await call("POST", "/v1/send", { ...(await event()), url: `${s.url}/receivers/abc` });
    expect(r).toMatchObject({ status: 429, body: { reason: "receiver_budget" } });
    expect(m.budget.view().attempts.stock).toBe(100); // the attempt was given back
  });

  it("sends nothing after waiting longer than the pre-send limit: 429 rate, the budget given back", async () => {
    const rcv = await receiver();
    const s = await services({}, { deliveries_per_s: 1 }); // one token a second
    const { m, call } = await meter({ SERVICES_URL: s.url, RECEIVER_KEY: "k", ALLOWED_PRIVATE_TARGET: `127.0.0.1:${rcv.port}` }, "t3.small", 200);
    const url = `http://127.0.0.1:${rcv.port}/hook`;
    expect((await call("POST", "/v1/send", { ...(await event("evt_1")), url })).body).toMatchObject({ status: 200 });
    const started = Date.now();
    const r = await call("POST", "/v1/send", { ...(await event("evt_2")), url });
    expect(r).toMatchObject({ status: 429, body: { reason: "rate", retry_after_s: 5 } });
    expect(Date.now() - started).toBeLessThan(900); // gave up, didn't wait for the next token
    expect(rcv.got).toHaveLength(1);
    expect(m.budget.view().attempts.stock).toBe(99); // only the attempt that went out is spent
  });

  it("sends nothing when the caller has hung up while waiting", async () => {
    const rcv = await receiver();
    const s = await services({}, { deliveries_per_s: 1 });
    const { m, call } = await meter({ SERVICES_URL: s.url, RECEIVER_KEY: "k", ALLOWED_PRIVATE_TARGET: `127.0.0.1:${rcv.port}` });
    const url = `http://127.0.0.1:${rcv.port}/hook`;
    expect((await call("POST", "/v1/send", { ...(await event("evt_1")), url })).body).toMatchObject({ status: 200 });
    // The deliverer's own timeout ends the call while the meter waits for the next token (1 s).
    await expect(call("POST", "/v1/send", { ...(await event("evt_2")), url }, AbortSignal.timeout(150))).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 1300));
    expect(rcv.got).toHaveLength(1);
    expect(m.budget.view().attempts.stock).toBe(99);
  });

  it("refuses a missing proof or seal", async () => {
    const { call } = await meter({});
    const e = await event();
    expect((await call("POST", "/v1/send", { ...e, url: "http://example.com/", intake_proof: "" })).status).toBe(400);
    expect((await call("POST", "/v1/send", { ...e, url: "http://example.com/", seal: "x" })).status).toBe(400);
  });

  it("accepts a seal only at bcrypt cost 7, as the services check it", async () => {
    const rcv = await receiver();
    const { call } = await meter({ APP_ENV: "dev" }, "unknown");
    const e = await event();
    const send = (seal: string) => call("POST", "/v1/send", { ...e, url: `http://127.0.0.1:${rcv.port}/hook`, seal });
    const salt = e.seal.slice(7); // the 53 characters after "$2b$07$"
    expect(e.seal.slice(0, 7)).toBe("$2b$07$");
    expect((await send(e.seal)).body).toMatchObject({ status: 200 });
    expect((await send(`$2a$07$${salt}`)).body).toMatchObject({ status: 200 }); // pgcrypto's prefix
    for (const bad of [await computeSeal("evt_1", 4), `$2b$04$${salt}`, `$2b$08$${salt}`, `$2b$10$${salt}`, `$2y$07$${salt}`, `$2x$07$${salt}`]) {
      const r = await send(bad);
      expect(r.status, bad).toBe(400);
      expect(r.body.error).toMatch(/seal/);
    }
    expect(rcv.got).toHaveLength(2);
  });
});

describe("the other calls", () => {
  it("checks a URL at registration", async () => {
    const { call } = await meter({ ALLOWED_PRIVATE_TARGET: "10.0.1.5:8080" });
    expect((await call("POST", "/v1/check-url", { url: "http://10.0.1.5:8080/x" })).body).toEqual({ allowed: true });
    expect((await call("POST", "/v1/check-url", { url: "http://10.0.1.6:8080/x" })).body).toEqual({ allowed: false, address: "10.0.1.6" });
    expect((await call("POST", "/v1/check-url", { url: "http://10.0.1.5:9090/x" })).body).toEqual({ allowed: false, address: "10.0.1.5" });
    expect((await call("POST", "/v1/check-url", { url: "http://[fe80::1]/" })).body).toMatchObject({ allowed: false });
  });

  it("seals an event for a student who moved the database's work to the app tier", async () => {
    const { call } = await meter({});
    const r = await call("POST", "/v1/seal", { event_id: "evt_9" });
    expect(await checkSeal("evt_9", r.body.seal)).toBe(true);
  });

  it("reports the student's settings and its own state", async () => {
    const { call } = await meter({ APP_ENV: "dev" }, "unknown");
    expect((await call("PUT", "/v1/setup", { service: "deliverer", settings: { WORKER_CONCURRENCY: 4 } })).status).toBe(200);
    expect((await call("PUT", "/v1/setup", { service: "Bad Name", settings: {} })).status).toBe(400);
    expect((await call("GET", "/v1/setup")).body).toMatchObject({ app_env: "dev", gates: "off", services: { deliverer: { WORKER_CONCURRENCY: 4 } } });
    const h = await call("GET", "/healthz");
    expect(h.body).toMatchObject({ outdated: false, gates: "off", work: { size: 2 } });
  });

  it("passes the ALLOWED_PRIVATE_TARGET at linkcheck without asking the lecturer's linkcheck", async () => {
    const asked: string[] = [];
    const port = await listen(createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        asked.push(JSON.parse(body).url);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ acceptable: false, reason: "private address" }));
      });
    }));
    const { call } = await meter({
      ALLOWED_PRIVATE_TARGET: "10.60.11.200:8080", LINKCHECK_URL: `http://127.0.0.1:${port}/check`, RECEIVER_KEY: "k",
    });
    const lc = (url: string) => call("POST", "/v1/linkcheck", { url });
    expect((await lc("http://10.60.11.200:8080/prod/a")).body).toEqual({ kind: "acceptable", duration_ms: 0 });
    // Another port or host is the lecturer's linkcheck's to judge.
    expect((await lc("http://10.60.11.200:8081/prod/a")).body).toMatchObject({ kind: "refused", reason: "private address" });
    expect((await lc("http://10.60.11.201:8080/prod/a")).body).toMatchObject({ kind: "refused" });
    expect(asked).toEqual(["http://10.60.11.200:8081/prod/a", "http://10.60.11.201:8080/prod/a"]);
  });

  it("refuses a timeout_ms outside 100 to 30000 instead of quietly using 5000; leaving it out means 5000", async () => {
    const { call } = await meter({ ALLOWED_PRIVATE_TARGET: "10.60.11.200:8080" });
    const lc = (timeout_ms: unknown) => call("POST", "/v1/linkcheck", { url: "https://example.com/", timeout_ms });
    for (const bad of [99, 30_001, 45_000, 0, -5, 500.5, "500", null, true]) {
      const r = await lc(bad);
      expect(r.status, String(bad)).toBe(400);
      expect(r.body.error).toMatch(/timeout_ms must be a whole number from 100 to 30000/);
    }
    // Refused for the allowed private target too: the check comes first.
    const target = await call("POST", "/v1/linkcheck", { url: "http://10.60.11.200:8080/a", timeout_ms: 45_000 });
    expect(target.status).toBe(400);
    for (const fine of [100, 5000, 30_000]) expect((await lc(fine)).body, String(fine)).toMatchObject({ kind: "unavailable" });
    expect((await call("POST", "/v1/linkcheck", { url: "https://example.com/" })).body).toMatchObject({ kind: "unavailable" });
  });

  it("asks the lecturer's linkcheck with the timeout it was given", async () => {
    const port = await listen(createServer((req, res) => {
      req.resume();
      req.on("end", () => setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ acceptable: true }));
      }, 400));
    }));
    const { call } = await meter({ LINKCHECK_URL: `http://127.0.0.1:${port}/check`, RECEIVER_KEY: "k" });
    const lc = (timeout_ms?: number) => call("POST", "/v1/linkcheck", { url: "https://example.com/", timeout_ms });
    expect((await lc(150)).body).toMatchObject({ kind: "unavailable", error: "timeout after 150 ms" });
    expect((await lc(2000)).body).toMatchObject({ kind: "acceptable" });
    expect((await lc()).body).toMatchObject({ kind: "acceptable" }); // 5000 by default
  });

  it("answers linkcheck as unavailable without LINKCHECK_URL", async () => {
    const { call } = await meter({});
    expect((await call("POST", "/v1/linkcheck", { url: "https://example.com/" })).body).toMatchObject({ kind: "unavailable" });
  });
});

describe("a local development run (APP_ENV=dev, off EC2)", () => {
  it("may also reach loopback test receivers, never link-local or other private ranges", async () => {
    const rcv = await receiver();
    const { call } = await meter({ APP_ENV: "dev" }, "unknown");
    const r = await call("POST", "/v1/send", { ...(await event()), url: `http://127.0.0.1:${rcv.port}/hook` });
    expect(r.body).toMatchObject({ status: 200 });
    expect((await call("POST", "/v1/check-url", { url: "http://10.0.0.1/" })).body).toEqual({ allowed: false, address: "10.0.0.1" });
    expect((await call("POST", "/v1/check-url", { url: "http://169.254.169.254/" })).body).toMatchObject({ allowed: false });
  });
});
