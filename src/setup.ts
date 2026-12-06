import { readFileSync } from "node:fs";
import type { Config } from "./config.ts";
import type { GateNumbers } from "./gates.ts";
import { METER_VERSION } from "./version.ts";

// The setup report (CONCEPT.md 4.1): with every delivery and every linkcheck call the meter
// sends its version, the instance type, its settings and the settings the student's services
// reported (PUT /v1/setup), so the lecturer's logs show the real setup of every run. Since 0.4.2
// every lease and linkcheck call also carries a short `setup` field in its body (leaseSetup).

export const SETUP_HEADER = "webhook-relay-setup";
export const METER_HEADER = "webhook-relay-meter";
export const MAX_SERVICES = 8;
/**
 * The most one service's settings may take, as the JSON the header carries (non-ASCII escaped
 * as \uXXXX). 8 services at this size and the meter's own part stay under MAX_HEADER_BYTES
 * (tests/setup.test.ts builds that worst case); the relay's own reports take about 200 bytes.
 */
export const MAX_REPORT_BYTES = 360;
/**
 * The whole webhook-relay-setup header value at most (contract 0.4.2): far below Node's default
 * 16 KiB header limit at a student's receiver and inside the 8 KB of headers WAF inspects.
 */
export const MAX_HEADER_BYTES = 4096;

/**
 * Variables that let a student who runs the published image steer it from outside (review M-01):
 * code loaded into the meter (NODE_OPTIONS), other trusted certificates (NODE_EXTRA_CA_CERTS,
 * SSL_CERT_FILE, SSL_CERT_DIR, NODE_USE_SYSTEM_CA), no certificate check at all
 * (NODE_TLS_REJECT_UNAUTHORIZED) and a proxy for fetch (NODE_USE_ENV_PROXY with HTTP(S)_PROXY).
 * The first six are the contract's list; the last three go further in the same direction.
 * Outside a local development run the meter refuses to start with any of them set.
 */
export const ENV_FLAG_NAMES = [
  "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "NODE_USE_ENV_PROXY", "HTTP_PROXY", "HTTPS_PROXY",
  "SSL_CERT_DIR", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_USE_SYSTEM_CA",
] as const;

/** Which of ENV_FLAG_NAMES are set (not empty), also in lower case (http_proxy): names only, never values. */
export function envFlags(env: Record<string, string | undefined>): string[] {
  return ENV_FLAG_NAMES.filter((n) => (env[n] ?? env[n.toLowerCase()] ?? "").trim() !== "");
}

/**
 * Signs of running on AWS that don't need the instance metadata service, which the student
 * can switch off in their own launch template (security review C1): the board asset tag of a
 * Nitro instance is its instance id, a Xen instance's hypervisor UUID starts with "ec2"
 * (both from AWS's "Detect whether a host is an EC2 instance"), and ECS and Lambda set their
 * own variables. Each sign can only add: hiding one doesn't make a machine "off AWS".
 */
export function awsSigns(
  env: Record<string, string | undefined> = process.env,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string[] {
  const file = (p: string) => {
    try {
      return read(p).trim();
    } catch {
      return "";
    }
  };
  const signs: string[] = [];
  if (/^i-[0-9a-f]{8,}$/.test(file("/sys/devices/virtual/dmi/id/board_asset_tag"))) signs.push("board_asset_tag");
  if (/^ec2/i.test(file("/sys/hypervisor/uuid"))) signs.push("hypervisor_uuid");
  for (const v of ["ECS_CONTAINER_METADATA_URI_V4", "ECS_CONTAINER_METADATA_URI", "AWS_EXECUTION_ENV"]) {
    if (env[v]) signs.push(v);
  }
  return signs;
}

/** Where the meter runs: the instance type (or "unknown") and whether it is on AWS at all. */
export async function detectHost(): Promise<{ instanceType: string; onAws: boolean }> {
  const type = await instanceType();
  return { instanceType: type, onAws: type !== "unknown" || awsSigns().length > 0 };
}

/** The EC2 instance type through IMDSv2, or "unknown" off EC2 (1 second budget). */
export async function instanceType(): Promise<string> {
  try {
    const signal = AbortSignal.timeout(1000);
    const token = await fetch("http://169.254.169.254/latest/api/token", {
      method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": "60" }, signal,
    });
    if (!token.ok) return "unknown";
    const res = await fetch("http://169.254.169.254/latest/meta-data/instance-type", {
      headers: { "x-aws-ec2-metadata-token": await token.text() }, signal,
    });
    return res.ok ? (await res.text()).trim() : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * JSON with every character outside printable ASCII escaped as \uXXXX (contract 0.4.2): still
 * the same JSON value, and always a valid header value. undici refuses a header character above
 * U+00FF ("Cannot convert argument to a ByteString"), which made every delivery fail (M-04).
 */
export function asciiJson(v: unknown): string {
  return JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A refused PUT /v1/setup: 400 for a malformed report, 413 for one too large. */
export interface PutRefusal {
  status: 400 | 413;
  error: string;
}

/** What the student's services reported about themselves: shown as reported, not checked. */
export class ServiceReports {
  private readonly reports = new Map<string, unknown>();
  /** Goes up with every change, so a header built from the reports is built again only then. */
  version = 0;

  /**
   * Stores one service's settings, unless the report is malformed or too large; `headerBytes`
   * says how large the whole header would be with these services in it.
   */
  put(service: unknown, settings: unknown, headerBytes: (services: Record<string, unknown>) => number): PutRefusal | undefined {
    if (typeof service !== "string" || !/^[a-z0-9-]{1,32}$/.test(service)) return { status: 400, error: "service must be 1 to 32 of a-z, 0-9, -" };
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return { status: 400, error: "settings must be an object" };
    const size = asciiJson(settings).length;
    if (size > MAX_REPORT_BYTES) {
      return { status: 413, error: `settings must be at most ${MAX_REPORT_BYTES} bytes as JSON (non-ASCII counts as \\uXXXX), got ${size}` };
    }
    if (!this.reports.has(service) && this.reports.size >= MAX_SERVICES) return { status: 400, error: `at most ${MAX_SERVICES} services` };
    const total = headerBytes({ ...this.view(), [service]: settings });
    if (total > MAX_HEADER_BYTES) {
      return { status: 413, error: `the setup report header would be ${total} bytes; it may be at most ${MAX_HEADER_BYTES}` };
    }
    this.reports.set(service, settings);
    this.version++;
    return undefined;
  }

  view(): Record<string, unknown> {
    return Object.fromEntries(this.reports);
  }
}

/** The `setup` field of every lease and linkcheck body (contract 0.4.2). */
export interface LeaseSetup {
  meter_version: string;
  app_env: string;
  on_aws: boolean;
  /** Whether the speed limits hold (false only in a local development run). */
  gates: boolean;
  arch: string;
  env_flags: string[];
}

export interface HostFacts {
  instanceType: string;
  onAws: boolean;
  arch: string;
}

/**
 * The setup report of one meter process: its own facts, the speed limits as they are now, and
 * the services' reports. Only behaviour settings, never secrets.
 */
export class Setup {
  readonly reports = new ServiceReports();
  private cached?: { key: string; value: string };

  private readonly c: Config;
  private readonly host: HostFacts;
  /** A random UUID made when the meter starts: a new one tells the relay to report again (M-03). */
  readonly bootId: string;
  private readonly gates: () => GateNumbers | "off";

  constructor(c: Config, host: HostFacts, bootId: string, gates: () => GateNumbers | "off") {
    this.c = c;
    this.host = host;
    this.bootId = bootId;
    this.gates = gates;
  }

  report(services: Record<string, unknown> = this.reports.view()): Record<string, unknown> {
    return {
      meter: METER_VERSION,
      boot_id: this.bootId,
      instance_type: this.host.instanceType,
      on_aws: this.host.onAws,
      app_env: this.c.appEnv,
      arch: this.host.arch,
      env_flags: this.c.envFlags,
      settings: {
        ALLOWED_PRIVATE_TARGET: this.c.allowedPrivateTarget ?? null,
        DELIVERY_TIMEOUT_MS: this.c.deliveryTimeoutMs,
        METER_HOST: this.c.host,
      },
      gates: this.gates(),
      services,
    };
  }

  /** The webhook-relay-setup header value: printable ASCII, at most MAX_HEADER_BYTES; built again only after a change. */
  headerValue(): string {
    const key = `${this.reports.version}|${JSON.stringify(this.gates())}`;
    if (this.cached?.key !== key) {
      let value = asciiJson(this.report());
      // Can't happen with MAX_REPORT_BYTES as it is (tests/setup.test.ts); if it did, the names
      // of the services still go, without their settings, rather than an oversized header.
      if (value.length > MAX_HEADER_BYTES) {
        value = asciiJson({ ...this.report(Object.fromEntries(Object.keys(this.reports.view()).map((n) => [n, "too large"]))), services_cut: true });
      }
      this.cached = { key, value };
    }
    return this.cached.value;
  }

  headers(): Record<string, string> {
    return { [METER_HEADER]: METER_VERSION, [SETUP_HEADER]: this.headerValue() };
  }

  /** Stores a service's report (PUT /v1/setup), unless it is malformed or the header would grow too large. */
  put(service: unknown, settings: unknown): PutRefusal | undefined {
    return this.reports.put(service, settings, (services) => asciiJson(this.report(services)).length);
  }

  leaseSetup(): LeaseSetup {
    return {
      meter_version: METER_VERSION,
      app_env: this.c.appEnv,
      on_aws: this.host.onAws,
      gates: this.gates() !== "off",
      arch: this.host.arch,
      env_flags: this.c.envFlags,
    };
  }
}
