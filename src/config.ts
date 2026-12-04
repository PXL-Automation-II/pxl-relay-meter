import type { Reach } from "./addresses.ts";

// The meter's settings (contract section 6), read from the environment at startup.

export interface Config {
  receiverKey?: string;
  servicesUrl?: string;
  linkcheckUrl?: string;
  appEnv: string;
  /** host:port of the student's test receiver: the one internal address deliveries may go to. */
  allowedPrivateTarget?: string;
  deliveryTimeoutMs: number;
  port: number;
  /** 127.0.0.1 on EC2 (host network); 0.0.0.0 only inside a container published as -p 127.0.0.1:8787:8787. */
  host: string;
}

/** Per attempt, as the deliverer's DELIVERY_TIMEOUT_MS (SPEC sections 10 and 11): the meter gets the same value. */
export const DELIVERY_TIMEOUT_RANGE = { min: 100, max: 10_000 } as const;

/** A whole number within `range`, read as the relay's own settings read it; `fallback` when unset. */
function wholeNumber(
  env: Record<string, string | undefined>, name: string, fallback: number, range: { min: number; max: number },
): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(n >= range.min && n <= range.max)) {
    throw new Error(`${name} must be a whole number from ${range.min} to ${range.max}, got "${raw}"`);
  }
  return n;
}

export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const target = env["ALLOWED_PRIVATE_TARGET"]?.trim() || undefined;
  if (target !== undefined && parseTarget(target) === undefined) {
    throw new Error(`ALLOWED_PRIVATE_TARGET must be host:port, got "${target}"`);
  }
  const timeout = wholeNumber(env, "DELIVERY_TIMEOUT_MS", 10_000, DELIVERY_TIMEOUT_RANGE);
  const port = Number(env["METER_PORT"] ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("METER_PORT must be a port number");
  return {
    receiverKey: env["RECEIVER_KEY"] || undefined,
    servicesUrl: env["SERVICES_URL"]?.replace(/\/+$/, "") || undefined,
    linkcheckUrl: env["LINKCHECK_URL"] || undefined,
    appEnv: env["APP_ENV"] || "prod",
    allowedPrivateTarget: target,
    deliveryTimeoutMs: timeout,
    port,
    host: env["METER_HOST"] === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1",
  };
}

/** "host:port" or "[v6]:port" into its parts, lower case; undefined when it isn't that. */
export function parseTarget(t: string): { host: string; port: string } | undefined {
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(t.trim());
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65_535) return undefined;
  return { host: m[1]!.toLowerCase().replace(/^\[|\]$/g, ""), port: String(Number(m[2])) };
}

/**
 * What a delivery to `url` may reach: private addresses only for the one allowed target;
 * in a local development run (off EC2) also loopback, for local test receivers.
 */
export function reachFor(url: URL, target: string | undefined, localDev: boolean): Reach {
  if (privateAllowedFor(url, target)) return "private";
  return localDev ? "loopback" : "public";
}

/** Whether `url` is the one allowed private target (host and port). */
export function privateAllowedFor(url: URL, target: string | undefined): boolean {
  if (!target) return false;
  const t = parseTarget(target);
  if (!t) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return host === t.host && port === t.port;
}
