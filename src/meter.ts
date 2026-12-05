import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Budget, type Kind } from "./budget.ts";
import { onLecturerServices, privateAllowedFor, reachFor, type Config } from "./config.ts";
import { deliveryBody, deliveryHeaders, RESPONSE_START_BYTES } from "./delivery.ts";
import { Gates } from "./gates.ts";
import { checkHostAtRegistration, postChecked } from "./http.ts";
import { linkcheck } from "./linkcheck.ts";
import { contentSha256 } from "./services.ts";
import { buildSetupReport, detectHost, ServiceReports } from "./setup.ts";
import { compareVersions, METER_VERSION } from "./version.ts";
import { computeProof, computeSeal, PROOF_PATTERN, ROUNDS_PER_UNIT, SEAL_COST, SEAL_PATTERN, WaitGivenUp, WorkPool } from "./work.ts";

// The meter's HTTP API for the student's code (contract section 2), on 127.0.0.1 only.

export const MAX_BODY_BYTES = 1024 * 1024;

/**
 * The most a send may spend before its request goes out: the budget lease, the speed limit and
 * the wait for the work pool (not the work itself). Beyond it the meter answers 429 "rate" and
 * sends nothing, so one attempt takes at most about this plus DELIVERY_TIMEOUT_MS and stays inside
 * the deliverer's SQS visibility timeout (DELIVERY_TIMEOUT_MS + 30 s): a message never comes back
 * while its attempt is still on its way.
 */
export const PRE_SEND_LIMIT_MS = 15_000;
/** retry_after_s of a send given up at PRE_SEND_LIMIT_MS. */
export const BUSY_RETRY_AFTER_S = 5;
/** POST /v1/linkcheck: timeout_ms when the call leaves it out, and its range. */
export const LINKCHECK_TIMEOUT = { default: 5000, min: 100, max: 30_000 } as const;
const ID_PATTERN = /^[\x21-\x7e]{1,200}$/;
/** The webhook-relay-nonce the event arrived with: 0 to 200 printable ASCII characters. */
const NONCE_PATTERN = /^[\x21-\x7e]{0,200}$/;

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
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface Meter {
  server: Server;
  budget: Budget;
  gates: Gates;
  pool: WorkPool;
}

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

class BadRequest extends Error {}

const ok = (body: unknown): Answer => ({ status: 200, body });
const tooMany = (reason: string, retryAfterS: number): Answer =>
  ({ status: 429, body: { reason, retry_after_s: retryAfterS }, headers: { "retry-after": String(retryAfterS) } });

function str(b: Record<string, unknown>, key: string, pattern?: RegExp): string {
  const v = b[key];
  if (typeof v !== "string" || (pattern && !pattern.test(v))) throw new BadRequest(`${key} is missing or not valid`);
  return v;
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
  if (!localDev) {
    if (c.lecturerServices === undefined) throw new Error("on AWS the meter needs the lecturer's services built in: use the published image");
    if (c.receiverKey === undefined) throw new Error("on AWS the meter needs RECEIVER_KEY");
    onLecturerServices("SERVICES_URL", c.servicesUrl, c.lecturerServices);
    onLecturerServices("LINKCHECK_URL", c.linkcheckUrl, c.lecturerServices);
  }
  const servicesUrl = localDev ? (c.servicesUrl ?? c.lecturerServices) : c.lecturerServices;
  const linkcheckUrl = c.linkcheckUrl ?? (localDev || servicesUrl === undefined ? undefined : `${servicesUrl}/linkcheck`);
  const gates = new Gates(!localDev);
  const pool = new WorkPool();
  const reports = new ServiceReports();
  const budget = new Budget({
    servicesUrl, receiverKey: c.receiverKey, localAllowance: localDev, fetchImpl: o.fetchImpl, now,
    onAnswer: (a) => { if (a.gates) gates.set(a.gates); },
  });
  const servicesHost = servicesUrl ? new URL(servicesUrl).host : undefined;
  const setup = () => buildSetupReport(c, instance, onAws, gates.view(), reports.view());

  async function intake(b: Record<string, unknown>): Promise<Answer> {
    const eventId = str(b, "event_id", ID_PATTERN);
    const nonce = b["nonce"] === undefined ? "" : str(b, "nonce", NONCE_PATTERN);
    const wait = gates.events?.tryTake() ?? 0;
    if (wait > 0) return tooMany("rate", Math.max(1, Math.ceil(wait / 1000)));
    const t = await budget.take("events");
    if (!t.ok) return tooMany("budget", t.retryAfterS);
    const started = now();
    const proof = await pool.run(() => computeProof("intake", { eventId, nonce }, rounds.intake));
    return ok({ proof, waited_ms: now() - started });
  }

  /** `gone` is aborted when the caller hangs up: then nothing is sent. */
  async function send(b: Record<string, unknown>, gone: AbortSignal): Promise<Answer> {
    const arrived = now();
    const url = httpUrl(b["url"]);
    const eventId = str(b, "event_id", ID_PATTERN);
    const acceptedAt = new Date(str(b, "accepted_at"));
    if (Number.isNaN(acceptedAt.getTime())) throw new BadRequest("accepted_at is not a date");
    const requestNumber = b["request_number"];
    if (!Number.isInteger(requestNumber) || (requestNumber as number) < 1) throw new BadRequest("request_number must be 1 or more");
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
      nonce: b["nonce"] === undefined ? "" : str(b, "nonce", NONCE_PATTERN),
      intakeProof: str(b, "intake_proof", PROOF_PATTERN),
      seal: str(b, "seal", SEAL_PATTERN),
    };

    // The budget first: a refusal means nothing was sent, and the message stays queued.
    const taken: Kind[] = [];
    const a = await budget.take("attempts");
    if (!a.ok) return tooMany("budget", a.retryAfterS);
    taken.push("attempts");
    if (servicesHost !== undefined && url.host === servicesHost) {
      const rc = await budget.take("receiver");
      if (!rc.ok) {
        for (const k of taken) budget.giveBack(k);
        return tooMany("receiver_budget", rc.retryAfterS);
      }
    }

    // Too long a wait, or a caller that has gone: nothing is sent and the budget goes back.
    const left = () => preSendLimitMs - (now() - arrived);
    const giveUp = (): Answer => {
      for (const k of taken) budget.giveBack(k);
      return tooMany("rate", BUSY_RETRY_AFTER_S);
    };
    const started = now();
    if (gates.deliveries && !(await gates.deliveries.take({ maxWaitMs: left(), signal: gone }))) return giveUp();
    const workStarted = now();
    let attemptProof: string;
    try {
      attemptProof = await pool.run(
        () => computeProof("attempt", { eventId, nonce: r.nonce }, rounds.attempt, r.requestNumber),
        { maxWaitMs: left(), signal: gone },
      );
    } catch (err) {
      if (err instanceof WaitGivenUp) return giveUp();
      throw err;
    }
    const workMs = now() - workStarted;
    if (gone.aborted) return giveUp();
    const body = deliveryBody(r);
    const sendStarted = now();
    const res = await postChecked(r.url, {
      headers: {
        ...deliveryHeaders(r, body, attemptProof, setup(), Math.floor(now() / 1000)),
        // The lecturer's receivers sit behind CloudFront's origin access control (decision 74).
        ...(url.host === servicesHost ? { "x-amz-content-sha256": contentSha256(body) } : {}),
      },
      body,
      timeoutMs: c.deliveryTimeoutMs,
      reach: reachFor(url, c.allowedPrivateTarget, localDev),
      maxBodyBytes: RESPONSE_START_BYTES,
    });
    return ok({
      status: res.status,
      error: res.error,
      blocked_address: res.blockedAddress,
      retry_after: res.headers?.get("retry-after") ?? undefined,
      body_start: res.bodyStart,
      // waited_ms: everything before the request went out (the gate and the work); not the endpoint's time.
      waited_ms: sendStarted - started,
      work_ms: workMs,
      duration_ms: now() - sendStarted,
    });
  }

  async function seal(b: Record<string, unknown>): Promise<Answer> {
    const eventId = str(b, "event_id", ID_PATTERN);
    return ok({ seal: await pool.run(() => computeSeal(eventId, sealCost)) });
  }

  async function checkUrl(b: Record<string, unknown>): Promise<Answer> {
    const url = httpUrl(b["url"]);
    const address = await checkHostAtRegistration(url, reachFor(url, c.allowedPrivateTarget, localDev));
    return ok(address === undefined ? { allowed: true } : { allowed: false, address });
  }

  async function check(b: Record<string, unknown>): Promise<Answer> {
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
    const r = await linkcheck({ url: linkcheckUrl, timeoutMs, receiverKey: c.receiverKey, setup: setup() }, url.href);
    const { durationMs, ...rest } = r;
    return ok({ ...rest, duration_ms: durationMs });
  }

  function health(): Answer {
    const outdated = budget.minVersion !== undefined && compareVersions(METER_VERSION, budget.minVersion) < 0;
    return ok({
      version: METER_VERSION,
      min_version: budget.minVersion ?? null,
      outdated,
      instance_type: instance,
      gates: gates.view(),
      budget: budget.view(),
      work: { ...pool.stats, arch: process.arch, rounds_per_unit: rounds },
    });
  }

  async function route(req: IncomingMessage, gone: AbortSignal): Promise<Answer> {
    const path = (req.url ?? "/").split("?")[0];
    const key = `${req.method} ${path}`;
    switch (key) {
      case "GET /healthz": return health();
      case "GET /v1/setup": return ok(setup().report);
      case "PUT /v1/setup": {
        const b = await readJson(req);
        const err = reports.put(b["service"], b["settings"]);
        if (err) throw new BadRequest(err);
        return ok(setup().report);
      }
      case "POST /v1/intake": return intake(await readJson(req));
      case "POST /v1/send": return send(await readJson(req), gone);
      case "POST /v1/seal": return seal(await readJson(req));
      case "POST /v1/check-url": return checkUrl(await readJson(req));
      case "POST /v1/linkcheck": return check(await readJson(req));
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
      .catch((err: unknown): Answer => err instanceof BadRequest
        ? { status: 400, body: { error: err.message } }
        : { status: 500, body: { error: (err as Error).message } })
      .then((a) => {
        res.writeHead(a.status, { "content-type": "application/json", ...a.headers });
        res.end(JSON.stringify(a.body));
      });
  });
  return { server, budget, gates, pool };
}
