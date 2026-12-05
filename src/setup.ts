import { readFileSync } from "node:fs";
import type { Config } from "./config.ts";
import type { GateNumbers } from "./gates.ts";
import { METER_VERSION } from "./version.ts";

// The setup report (CONCEPT.md 4.1): with every delivery and every linkcheck call the meter
// sends its version, the instance type, its settings and the settings the student's services
// reported (PUT /v1/setup), so the lecturer's logs show the real setup of every run.

export const SETUP_HEADER = "webhook-relay-setup";
export const METER_HEADER = "webhook-relay-meter";
export const MAX_SERVICES = 8;
export const MAX_REPORT_BYTES = 2048;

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

export interface SetupReport {
  headers: Record<string, string>;
  report: Record<string, unknown>;
}

/** What the student's services reported about themselves: shown as reported, not checked. */
export class ServiceReports {
  private readonly reports = new Map<string, unknown>();

  /** Returns an error text, or undefined when stored. */
  put(service: unknown, settings: unknown): string | undefined {
    if (typeof service !== "string" || !/^[a-z0-9-]{1,32}$/.test(service)) return "service must be 1 to 32 of a-z, 0-9, -";
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return "settings must be an object";
    if (Buffer.byteLength(JSON.stringify(settings)) > MAX_REPORT_BYTES) return `settings must be at most ${MAX_REPORT_BYTES} bytes`;
    if (!this.reports.has(service) && this.reports.size >= MAX_SERVICES) return `at most ${MAX_SERVICES} services`;
    this.reports.set(service, settings);
    return undefined;
  }

  view(): Record<string, unknown> {
    return Object.fromEntries(this.reports);
  }
}

/** Only behaviour settings, never secrets. */
export function buildSetupReport(
  c: Config, instance: string, onAws: boolean, gates: GateNumbers | "off", services: Record<string, unknown>,
): SetupReport {
  const report = {
    meter: METER_VERSION,
    instance_type: instance,
    on_aws: onAws,
    app_env: c.appEnv,
    settings: { ALLOWED_PRIVATE_TARGET: c.allowedPrivateTarget ?? null, DELIVERY_TIMEOUT_MS: c.deliveryTimeoutMs },
    gates,
    services,
  };
  return { report, headers: { [SETUP_HEADER]: JSON.stringify(report), [METER_HEADER]: METER_VERSION } };
}
