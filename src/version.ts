// The meter's version: sent with every delivery (webhook-relay-meter) and every budget lease.
// The lecturer's services refuse a lease from a meter older than min_version once that takes
// effect (an announced date).
export const METER_VERSION = "0.4.1";
export const USER_AGENT = `PXL-Relay/${METER_VERSION}`;

/** -1, 0 or 1, comparing dotted numeric versions ("0.3.0" < "0.10.0"). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}
