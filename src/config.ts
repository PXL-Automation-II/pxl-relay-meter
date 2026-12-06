import { classifyAddress, isLoopback, type Reach } from "./addresses.ts";
import { isIP } from "node:net";
import { LECTURER_SERVICES_URL, originOf } from "./services.ts";
import { envFlags } from "./setup.ts";

// The meter's settings (contract section 6), read from the environment at startup.

export interface Config {
  receiverKey?: string;
  /** The lecturer's services built into the image (services.ts), or undefined in a dev-only build. */
  lecturerServices?: string;
  /** SERVICES_URL: only a local development run (APP_ENV=dev, off AWS) may use another than the built-in one. */
  servicesUrl?: string;
  /** LINKCHECK_URL: outside a local development run only on the lecturer's services. */
  linkcheckUrl?: string;
  appEnv: string;
  /** host:port of the student's test receiver: the one internal address deliveries may go to. */
  allowedPrivateTarget?: string;
  deliveryTimeoutMs: number;
  port: number;
  /** 127.0.0.1 on EC2 (host network); 0.0.0.0 only inside a container published as -p 127.0.0.1:8787:8787. */
  host: string;
  /** Which of setup.ts ENV_FLAG_NAMES are set: names only. Outside a local development run, none may be. */
  envFlags: string[];
}

/** Per attempt, as the deliverer's DELIVERY_TIMEOUT_MS (SPEC sections 10 and 11): the meter gets the same value. */
export const DELIVERY_TIMEOUT_RANGE = { min: 100, max: 10_000 } as const;
/** The student's key as the lecturer's services hand it out (services src/store.ts KEY_RE). */
export const KEY_PATTERN = /^rk_[A-Za-z0-9_-]{32}$/;

/** A whole number within `range`, read as the relay's own settings read it; `fallback` when unset or empty. */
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

/**
 * Outside APP_ENV=dev the meter refuses to start unless checkOutsideLocalDev passes. Whether a
 * dev run is really local (off AWS) is only known at startup (createMeter), which checks the same.
 */
export function readConfig(
  env: Record<string, string | undefined> = process.env, lecturer: string = LECTURER_SERVICES_URL,
): Config {
  const appEnv = env["APP_ENV"]?.trim() || "prod";
  const servicesUrl = env["SERVICES_URL"]?.trim().replace(/\/+$/, "") || undefined;
  const linkcheckUrl = env["LINKCHECK_URL"]?.trim() || undefined;
  if (servicesUrl !== undefined && originOf(servicesUrl) === undefined) throw new Error(`SERVICES_URL must be an http(s) URL, got "${servicesUrl}"`);
  if (linkcheckUrl !== undefined && originOf(linkcheckUrl) === undefined) throw new Error(`LINKCHECK_URL must be an http(s) URL, got "${linkcheckUrl}"`);
  const target = env["ALLOWED_PRIVATE_TARGET"]?.trim() || undefined;
  if (target !== undefined && parseTarget(target) === undefined) {
    throw new Error(`ALLOWED_PRIVATE_TARGET must be host:port, got "${target}"`);
  }
  const c: Config = {
    receiverKey: env["RECEIVER_KEY"]?.trim() || undefined,
    lecturerServices: originOf(lecturer) === undefined ? undefined : lecturer.trim().replace(/\/+$/, ""),
    servicesUrl,
    linkcheckUrl,
    appEnv,
    allowedPrivateTarget: target,
    deliveryTimeoutMs: wholeNumber(env, "DELIVERY_TIMEOUT_MS", 10_000, DELIVERY_TIMEOUT_RANGE),
    // An empty METER_PORT is the default, not port 0 (a random port).
    port: wholeNumber(env, "METER_PORT", 8787, { min: 1, max: 65_535 }),
    host: env["METER_HOST"]?.trim() === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1",
    envFlags: envFlags(env),
  };
  if (appEnv !== "dev") checkOutsideLocalDev(c);
  return c;
}

/**
 * What a meter needs outside a local development run (decision 72, contract 0.4.2): the
 * lecturer's services built in, a RECEIVER_KEY of the right form, SERVICES_URL and LINKCHECK_URL
 * only on those services, none of the variables that steer Node from outside (setup.ts
 * ENV_FLAG_NAMES), and an ALLOWED_PRIVATE_TARGET that is a private IP address. Throws otherwise.
 */
export function checkOutsideLocalDev(c: Config): void {
  const where = "outside a local development run (APP_ENV=dev off AWS)";
  if (c.lecturerServices === undefined) {
    throw new Error(`this meter build has no lecturer's services built in (src/services.ts): ${where} the meter needs the published image`);
  }
  if (c.receiverKey === undefined) throw new Error(`${where} the meter needs RECEIVER_KEY`);
  if (!KEY_PATTERN.test(c.receiverKey)) {
    throw new Error("RECEIVER_KEY must be rk_ followed by 32 letters, digits, _ or -, as the lecturer gave it to you");
  }
  onLecturerServices("SERVICES_URL", c.servicesUrl, c.lecturerServices);
  onLecturerServices("LINKCHECK_URL", c.linkcheckUrl, c.lecturerServices);
  if (c.envFlags.length > 0) {
    throw new Error(`${where} the meter refuses to start with ${c.envFlags.join(", ")} set: remove ${c.envFlags.length > 1 ? "them" : "it"} from docker run`);
  }
  const problem = targetProblem(c.allowedPrivateTarget);
  if (problem) throw new Error(problem);
}

/**
 * Outside a local development run the one allowed private target must be an IP address in a
 * private range (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7), not loopback and not a name:
 * a name could be the lecturer's own host (its linkcheck would then never be asked) or resolve to
 * any private address (M-10).
 */
export function targetProblem(target: string | undefined): string | undefined {
  if (target === undefined) return undefined;
  const t = parseTarget(target);
  if (t === undefined) return `ALLOWED_PRIVATE_TARGET must be host:port, got "${target}"`;
  if (isIP(t.host) === 0 || classifyAddress(t.host) !== "private" || isLoopback(t.host)) {
    return `ALLOWED_PRIVATE_TARGET must be a private IP address and port (10/8, 172.16/12, 192.168/16, 100.64/10 or fc00::/7, ` +
      `not loopback or a name) outside a local development run, got "${target}"`;
  }
  return undefined;
}

/** Throws unless `url` is unset or on the same origin as the lecturer's services (`home`). */
export function onLecturerServices(name: string, url: string | undefined, home: string | undefined): void {
  if (url === undefined || (home !== undefined && originOf(url) === originOf(home))) return;
  throw new Error(
    `${name} is fixed to the lecturer's services (${home ?? "none built in"}): ` +
    "only a local development run (APP_ENV=dev, off AWS) may point it elsewhere",
  );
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

/** host:port of a URL: lower case, without a trailing dot or IPv6 brackets, with the scheme's default port. */
export function hostAndPort(url: URL): { host: string; port: string } {
  return {
    host: url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, ""),
    port: url.port || (url.protocol === "https:" ? "443" : "80"),
  };
}

/** Whether two URLs name the same host and port ("example.com." is "example.com", M-17). */
export function sameHost(a: URL, b: URL): boolean {
  const x = hostAndPort(a);
  const y = hostAndPort(b);
  return x.host === y.host && x.port === y.port;
}

/** Whether `url` is the one allowed private target (host and port). */
export function privateAllowedFor(url: URL, target: string | undefined): boolean {
  if (!target) return false;
  const t = parseTarget(target);
  if (!t) return false;
  const u = hostAndPort(url);
  return u.host === t.host.replace(/\.$/, "") && u.port === t.port;
}
