import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Budget, type Kind, type Log, type Take } from "./budget.ts";
import { checkOutsideLocalDev, privateAllowedFor, reachFor, sameHost, type Config } from "./config.ts";
import { deliveryBody, deliveryHeaders, RESPONSE_START_BYTES } from "./delivery.ts";
import { Gates, RateGate } from "./gates.ts";
import { AddressNotAllowedError, checkHostAtRegistration, checkLiteralHost, postChecked } from "./http.ts";
import { linkcheck } from "./linkcheck.ts";
import { contentSha256 } from "./services.ts";
import { detectHost, Setup } from "./setup.ts";
import { METER_VERSION } from "./version.ts";
import { computeProof, computeSeal, PROOF_PATTERN, ROUNDS_PER_UNIT, SEAL_COST, SEAL_PATTERN, WaitGivenUp, WorkPool } from "./work.ts";

// The meter's HTTP API for the student's code (contract section 2), on 127.0.0.1 only.

export const MAX_BODY_BYTES = 1024 * 1024;

/**
 * The most a call may spend before its request goes out (a send) or its work starts (an intake,
 * a seal): the budget lease, the speed limit and the wait for the work pool (not the work
 * itself). Beyond it the meter answers 429 "rate" and sends nothing, so one attempt takes at most
 * about this plus DELIVERY_TIMEOUT_MS and stays inside the deliverer's SQS visibility timeout
 * (DELIVERY_TIMEOUT_MS + 30 s): a message never comes back while its attempt is still on its way.
 */
export const PRE_SEND_LIMIT_MS = 15_000;
/** retry_after_s of a call given up at PRE_SEND_LIMIT_MS. */
export const BUSY_RETRY_AFTER_S = 5;
/** POST /v1/linkcheck: timeout_ms when the call leaves it out, and its range. */
export const LINKCHECK_TIMEOUT = { default: 5000, min: 100, max: 30_000 } as const;
/**
 * The meter asks the lecturer's linkcheck at most this often (M-07): linkcheck shares the
 * student's key with the leases, and the WAF allows 3,000 calls per key per 5 minutes. A call
 * waits at most maxWaitMs for its turn, inside the 5 s the relay's client adds to timeout_ms.
 */
export const LINKCHECK_RATE = { perSecond: 2, burst: 5, maxWaitMs: 4000 } as const;
/** webhook-attempt counts every request of a delivery, 429s included; far below this. */
export const MAX_REQUEST_NUMBER = 10_000;
const ID_PATTERN = /^[\x21-\x7e]{1,200}$/;
/** The webhook-relay-nonce the event arrived with: 0 to 200 printable ASCII characters. */
const NONCE_PATTERN = /^[\x21-\x7e]{0,200}$/;
/** accepted_at as the relay sends it (Date.toISOString), or any ISO 8601 time with a zone. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export interface MeterOptions {
  config: Config;
  /** For tests: the rounds per unit and the seal cost (the image always uses the fixed numbers). */
  roundsPerUnit?: { intake: number; attempt: number };
  sealCost?: number;
  /** For tests: PRE_SEND_LIMIT_MS. */
  preSendLimitMs?: number;
  instanceType?: string;
  /** For tests, with instanceType: whether the machine is on AWS (the image detects it: setup.ts detectHost). */
  onAws?: boolean;
  /** For tests: the speed limits on or off whatever the run (the image: on unless a local development run). */
  gatesOn?: boolean;
  /** For tests: the processor architecture the report shows (the image: process.arch). */
  arch?: string;
  /** For tests: the boot id (the image: a random UUID at every start). */
  bootId?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Structured logs of state changes (main.ts: JSON lines on stdout). */
  log?: Log;
}

export interface Meter {
  server: Server;
  budget: Budget;
  gates: Gates;
  pool: WorkPool;
  setup: Setup;
}

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

class BadRequest extends Error {}

const ok = (body: unknown): Answer => ({ status: 200, body });
const tooMany = (reason: string, retryAfterS: number): Answer =>
  ({ status: 429, body: { reason, retry_after_s: retryAfterS }, headers: { "retry-after": String(retryAfterS) } });
/** A budget refusal as the caller sees it; a used-up receiver allowance is "receiver_budget". */
const refusal = (t: Exclude<Take, { ok: true }>, receiver = false): Answer =>
  tooMany(receiver && t.reason === "budget" ? "receiver_budget" : t.reason, t.retryAfterS);

function str(b: Record<string, unknown>, key: string, pattern?: RegExp): string {
  const v = b[key];
  if (typeof v !== "string" || (pattern && !pattern.test(v))) throw new BadRequest(`${key} is missing or not valid`);
  return v;
}

/** The event's nonce: optional, "" when left out. */
function nonceOf(b: Record<string, unknown>): string {
  return b["nonce"] === undefined ? "" : str(b, "nonce", NONCE_PATTERN);
}

function httpUrl(raw: unknown): URL {
  if (typeof raw !== "string") throw new BadRequest("url is missing");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BadRequest("url is not a URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new BadRequest("url must be http or https");
  return u;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY_BYTES) throw new BadRequest(`body larger than ${MAX_BODY_BYTES} bytes`);
    chunks.push(c);
  }
  if (size === 0) return {};
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("body is not JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new BadRequest("body must be a JSON object");
  return v as Record<string, unknown>;
}

export async function createMeter(o: MeterOptions): Promise<Meter> {
  const c = o.config;
  const now = o.now ?? Date.now;
  const log: Log = o.log ?? (() => {});
  const rounds = o.roundsPerUnit ?? ROUNDS_PER_UNIT;
  const sealCost = o.sealCost ?? SEAL_COST;
  const preSendLimitMs = o.preSendLimitMs ?? PRE_SEND_LIMIT_MS;
  // Tests name the instance type (and whether it is on AWS: else whether the type is known).
  const { instanceType: instance, onAws } = o.instanceType !== undefined
    ? { instanceType: o.instanceType, onAws: o.onAws ?? o.instanceType !== "unknown" }
    : await detectHost();
  // A local development run (APP_ENV=dev, off AWS) goes without the speed limits, may reach
  // loopback addresses (local test receivers), may name other services (SERVICES_URL,
  // LINKCHECK_URL) and has an allowance of its own. On AWS, APP_ENV=dev changes none of that
  // (decision 72): a machine with its metadata service switched off is still on AWS.
  const localDev = c.appEnv === "dev" && !onAws;
  if (!localDev) checkOutsideLocalDev(c);
  const servicesUrl = localDev ? (c.servicesUrl ?? c.lecturerServices) : c.lecturerServices;
  const linkcheckUrl = c.linkcheckUrl ?? (localDev || servicesUrl === undefined ? undefined : `${servicesUrl}/linkcheck`);
  const gates = new Gates(o.gatesOn ?? !localDev, (from, to) => log("speed limits changed", { from, to }));
  const pool = new WorkPool();
  const setup = new Setup(c, { instanceType: instance, onAws, arch: o.arch ?? process.arch }, o.bootId ?? randomUUID(), () => gates.view());
  const budget = new Budget({
    servicesUrl, receiverKey: c.receiverKey, localAllowance: localDev, fetchImpl: o.fetchImpl, now, log,
    setup: () => setup.leaseSetup(),
    onAnswer: (a) => { if (a.gates) gates.set(a.gates); },
  });
  const linkcheckGate = new RateGate(LINKCHECK_RATE.perSecond, LINKCHECK_RATE.burst);
  const servicesBase = servicesUrl ? new URL(servicesUrl) : undefined;
  /** The lecturer's receivers: the services' host and port, also written with a trailing dot (M-17). */
  const toServices = (url: URL) => servicesBase !== undefined && sameHost(url, servicesBase);

  /** `gone` is aborted when the caller hangs up: then no work starts. */
  async function intake(b: Record<string, unknown>, gone: AbortSignal): Promise<Answer> {
    const arrived = now();
    const eventId = str(b, "event_id", ID_PATTERN);
    const nonce = nonceOf(b);
    const wait = gates.events?.tryTake() ?? 0;
    if (wait > 0) return tooMany("rate", Math.max(1, Math.ceil(wait / 1000)));
    const t = await budget.take("events");
    if (!t.ok) return refusal(t);
    // The same limit as a send (M-06): beyond it, or when the caller has gone, no work starts
    // and the budget goes back.
    const left = preSendLimitMs - (now() - arrived);
    const giveUp = (): Answer => {
      budget.giveBack("events");
      return tooMany("rate", BUSY_RETRY_AFTER_S);
    };
    if (left <= 0 || gone.aborted) return giveUp();
    let workStarted = 0;
    let proof: string;
    try {
      proof = await pool.run(() => {
        workStarted = now();
        return computeProof("intake", { eventId, nonce }, rounds.intake);
      }, { maxWaitMs: left, signal: gone });
    } catch (err) {
      if (err instanceof WaitGivenUp) return giveUp();
      throw err;
    }
    // waited_ms: from arrival to the answer, the lease and the work included; work_ms: the work alone (M-13).
    const end = now();
    return ok({ proof, waited_ms: end - arrived, work_ms: end - workStarted });
  }

  /** `gone` is aborted when the caller hangs up: then nothing is sent. */
  async function send(b: Record<string, unknown>, gone: AbortSignal): Promise<Answer> {
    const arrived = now();
    const url = httpUrl(b["url"]);
    if (url.username !== "" || url.password !== "") throw new BadRequest("url must not hold a user name or password");
    const eventId = str(b, "event_id", ID_PATTERN);
    const acceptedAt = new Date(str(b, "accepted_at", ISO_TIME));
    if (Number.isNaN(acceptedAt.getTime())) throw new BadRequest("accepted_at is not a date");
    const requestNumber = b["request_number"];
    if (!Number.isInteger(requestNumber) || (requestNumber as number) < 1 || (requestNumber as number) > MAX_REQUEST_NUMBER) {
      throw new BadRequest(`request_number must be a whole number from 1 to ${MAX_REQUEST_NUMBER}`);
    }
    if (b["is_replay"] !== undefined && typeof b["is_replay"] !== "boolean") throw new BadRequest("is_replay must be true or false");
    const r = {
      url: url.href,
      secret: str(b, "secret"),
      eventId,
      eventType: str(b, "event_type"),
      acceptedAt,
      payload: b["payload"] ?? null,
      requestNumber: requestNumber as number,
      isReplay: b["is_replay"] === true,
      // The nonce the event arrived with: it sets the size of the work, as at intake.
      nonce: nonceOf(b),
      intakeProof: str(b, "intake_proof", PROOF_PATTERN),
      seal: str(b, "seal", SEAL_PATTERN),
    };
    const reach = reachFor(url, c.allowedPrivateTarget, localDev);
    // An IP address that may not be reached is answered before any budget or work is spent (M-15).
    try {
      checkLiteralHost(url, reach);
    } catch (err) {
      if (!(err instanceof AddressNotAllowedError)) throw err;
      return ok({ error: err.message, blocked_address: err.address, waited_ms: 0, work_ms: 0, duration_ms: 0 });
    }
    const receiver = toServices(url);

    // The budget first: a refusal means nothing was sent, and the message stays queued.
    const taken: Kind[] = [];
    const giveBack = () => {
      for (const k of taken.splice(0)) budget.giveBack(k);
    };
    const a = await budget.take("attempts");
    if (!a.ok) return refusal(a);
    taken.push("attempts");
    if (receiver) {
      const rc = await budget.take("receiver");
      if (!rc.ok) {
        giveBack();
        return refusal(rc, true);
      }
      taken.push("receiver");
    }

    // Too long a wait, or a caller that has gone: nothing is sent and the budget goes back.
    const left = () => preSendLimitMs - (now() - arrived);
    const giveUp = (): Answer => {
      giveBack();
      return tooMany("rate", BUSY_RETRY_AFTER_S);
    };
    // The leases may already have taken the whole limit (each up to 3 s).
    if (left() <= 0 || gone.aborted) return giveUp();
    if (gates.deliveries && !(await gates.deliveries.take({ maxWaitMs: left(), signal: gone }))) return giveUp();
    let workStarted = 0;
    let attemptProof: string;
    try {
      attemptProof = await pool.run(() => {
        workStarted = now();
        return computeProof("attempt", { eventId, nonce: r.nonce }, rounds.attempt, r.requestNumber);
      }, { maxWaitMs: left(), signal: gone });
    } catch (err) {
      if (err instanceof WaitGivenUp) return giveUp();
      throw err;
    }
    const workMs = now() - workStarted;
    if (gone.aborted) return giveUp();
    const body = deliveryBody(r);
    const sendStarted = now();
    const res = await postChecked(r.url, {
      headers: deliveryHeaders(
        r, body, attemptProof, setup.headers(), Math.floor(now() / 1000),
        // The lecturer's receivers sit behind CloudFront's origin access control (decision 74).
        receiver ? { "x-amz-content-sha256": contentSha256(body) } : {},
      ),
      body,
      timeoutMs: c.deliveryTimeoutMs,
      reach,
      maxBodyBytes: RESPONSE_START_BYTES,
    });
    // A name that resolved to an address that isn't allowed: nothing left the machine (M-15).
    if (res.blockedAddress !== undefined) giveBack();
    return ok({
      status: res.status,
      error: res.error,
      blocked_address: res.blockedAddress,
      retry_after: res.headers?.get("retry-after") ?? undefined,
      body_start: res.bodyStart,
      // waited_ms: everything before the request went out (the leases, the gate and the work),
      // from the call's arrival (M-13); not the endpoint's time.
      waited_ms: sendStarted - arrived,
      work_ms: workMs,
      duration_ms: now() - sendStarted,
    });
  }

  async function seal(b: Record<string, unknown>, gone: AbortSignal): Promise<Answer> {
    const eventId = str(b, "event_id", ID_PATTERN);
    try {
      return ok({ seal: await pool.run(() => computeSeal(eventId, sealCost), { maxWaitMs: preSendLimitMs, signal: gone }) });
    } catch (err) {
      if (err instanceof WaitGivenUp) return tooMany("rate", BUSY_RETRY_AFTER_S);
      throw err;
    }
  }

  async function checkUrl(b: Record<string, unknown>): Promise<Answer> {
    const url = httpUrl(b["url"]);
    const address = await checkHostAtRegistration(url, reachFor(url, c.allowedPrivateTarget, localDev));
    return ok(address === undefined ? { allowed: true } : { allowed: false, address });
  }

  async function check(b: Record<string, unknown>, gone: AbortSignal): Promise<Answer> {
    const url = httpUrl(b["url"]);
    // Left out: the default. Given: a whole number in range, as the relay's settings require of
    // LINKCHECK_TIMEOUT_MS; anything else is refused rather than quietly replaced.
    const t = b["timeout_ms"];
    if (t !== undefined && !(Number.isInteger(t) && (t as number) >= LINKCHECK_TIMEOUT.min && (t as number) <= LINKCHECK_TIMEOUT.max)) {
      throw new BadRequest(`timeout_ms must be a whole number from ${LINKCHECK_TIMEOUT.min} to ${LINKCHECK_TIMEOUT.max}`);
    }
    const timeoutMs = t === undefined ? LINKCHECK_TIMEOUT.default : (t as number);
    // The one ALLOWED_PRIVATE_TARGET is acceptable without asking the lecturer's linkcheck: its
    // rules refuse http://, IP addresses and private ranges, which is exactly what that target is.
    if (privateAllowedFor(url, c.allowedPrivateTarget)) return ok({ kind: "acceptable", duration_ms: 0 });
    if (!linkcheckUrl || !c.receiverKey) {
      return ok({ kind: "unavailable", error: "LINKCHECK_URL or RECEIVER_KEY not set", duration_ms: 0 });
    }
    if (!(await linkcheckGate.take({ maxWaitMs: LINKCHECK_RATE.maxWaitMs, signal: gone }))) {
      return ok({ kind: "unavailable", error: `the meter asks linkcheck at most ${LINKCHECK_RATE.perSecond} times a second: try again`, duration_ms: 0 });
    }
    const r = await linkcheck({
      url: linkcheckUrl, timeoutMs, receiverKey: c.receiverKey, headers: setup.headers(), setup: setup.leaseSetup(), now,
    }, url.href);
    const { durationMs, ...rest } = r;
    return ok({ ...rest, duration_ms: durationMs });
  }

  function health(): Answer {
    return ok({
      version: METER_VERSION,
      boot_id: setup.bootId,
      min_version: budget.minVersion ?? null,
      min_version_from: budget.minVersionFrom ?? null,
      outdated: budget.outdated(),
      instance_type: instance,
      gates: gates.view(),
      budget: budget.view(),
      work: { ...pool.stats, arch: o.arch ?? process.arch, rounds_per_unit: rounds },
    });
  }

  async function route(req: IncomingMessage, gone: AbortSignal): Promise<Answer> {
    const path = (req.url ?? "/").split("?")[0];
    const key = `${req.method} ${path}`;
    switch (key) {
      case "GET /healthz": return health();
      case "GET /v1/setup": return ok(setup.report());
      case "PUT /v1/setup": {
        const b = await readJson(req);
        const refused = setup.put(b["service"], b["settings"]);
        if (refused) return { status: refused.status, body: { error: refused.error } };
        return ok(setup.report());
      }
      case "POST /v1/intake": return intake(await readJson(req), gone);
      case "POST /v1/send": return send(await readJson(req), gone);
      case "POST /v1/seal": return seal(await readJson(req), gone);
      case "POST /v1/check-url": return checkUrl(await readJson(req));
      case "POST /v1/linkcheck": return check(await readJson(req), gone);
      default: return { status: 404, body: { error: `no route ${key}` } };
    }
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // The response closes before it was written: the caller hung up (its own timeout, a restart).
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) gone.abort();
    });
    route(req, gone.signal)
      .catch((err: unknown): Answer => {
        if (err instanceof BadRequest) return { status: 400, body: { error: err.message } };
        log("call failed", { call: `${req.method} ${req.url}`, error: (err as Error)?.message ?? String(err) });
        return { status: 500, body: { error: (err as Error)?.message ?? String(err) } };
      })
      .then((a) => {
        if (res.destroyed) return;
        res.writeHead(a.status, { "content-type": "application/json", ...a.headers });
        res.end(JSON.stringify(a.body));
      });
  });
  return { server, budget, gates, pool, setup };
}

/**
 * Stops the meter: no new connections, idle ones closed at once, and after `deadlineMs` the
 * calls still running too (M-21; Node's server.close waits for every open connection).
 */
export function shutdown(server: Server, deadlineMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => server.closeAllConnections(), deadlineMs);
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections();
  });
}
