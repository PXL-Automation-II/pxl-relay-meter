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
}

export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const target = env["ALLOWED_PRIVATE_TARGET"]?.trim() || undefined;
  if (target !== undefined && parseTarget(target) === undefined) {
    throw new Error(`ALLOWED_PRIVATE_TARGET must be host:port, got "${target}"`);
  }
  const timeout = Number(env["DELIVERY_TIMEOUT_MS"] ?? 10_000);
  const port = Number(env["METER_PORT"] ?? 8787);
  if (!(timeout >= 100 && timeout <= 60_000)) throw new Error("DELIVERY_TIMEOUT_MS must be 100 to 60000");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("METER_PORT must be a port number");
  return {
    receiverKey: env["RECEIVER_KEY"] || undefined,
    servicesUrl: env["SERVICES_URL"]?.replace(/\/+$/, "") || undefined,
    linkcheckUrl: env["LINKCHECK_URL"] || undefined,
    appEnv: env["APP_ENV"] || "prod",
    allowedPrivateTarget: target,
    deliveryTimeoutMs: timeout,
    port,
  };
}

/** "host:port" or "[v6]:port" into its parts, lower case; undefined when it isn't that. */
export function parseTarget(t: string): { host: string; port: string } | undefined {
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(t.trim());
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65_535) return undefined;
  return { host: m[1]!.toLowerCase().replace(/^\[|\]$/g, ""), port: String(Number(m[2])) };
}

/** Whether a delivery to `url` may go to a private address: only to the one allowed target. */
export function privateAllowedFor(url: URL, target: string | undefined): boolean {
  if (!target) return false;
  const t = parseTarget(target);
  if (!t) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return host === t.host && port === t.port;
}
