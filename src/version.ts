// The meter's version: sent with every delivery (webhook-relay-meter) and every budget lease.
// The lecturer's services refuse a lease from a meter older than min_version once that takes
// effect (an announced date). package.json carries the same version (tests/version.test.ts).
export const METER_VERSION = "0.4.2";
export const USER_AGENT = `PXL-Relay/${METER_VERSION}`;

/** major.minor.patch and the dot-separated prerelease after "-"; build metadata after "+" is ignored. */
function parse(v: string): { core: number[]; pre: string[] } {
  const bare = v.trim().replace(/\+.*$/, "");
  const dash = bare.indexOf("-");
  const main = dash < 0 ? bare : bare.slice(0, dash);
  const pre = dash < 0 ? "" : bare.slice(dash + 1);
  return { core: main.split(".").map((x) => Number.parseInt(x, 10) || 0), pre: pre === "" ? [] : pre.split(".") };
}

/**
 * -1, 0 or 1 by semver 2.0.0 precedence (semver.org, item 11): "0.3.0" < "0.10.0", and a
 * prerelease ranks below its release ("0.4.1-rc.1" < "0.4.1"). Prerelease identifiers compare one
 * by one: numeric ones numerically and below alphanumeric ones; a shorter list ranks lower.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const d = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  // A release (no prerelease) ranks above any prerelease of the same version.
  if (pa.pre.length === 0 || pb.pre.length === 0) return Math.sign(pb.pre.length - pa.pre.length);
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return Math.sign(d);
    } else if (nx !== ny) {
      return nx ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}
