import { BlockList, isIP } from "node:net";

// SSRF protection (WEBHOOK-RELAY.md 7.1, 12.8). Each address is one of:
// - "public": always allowed;
// - "private": private ranges and loopback; allowed only for the one ALLOWED_PRIVATE_TARGET;
// - "blocked": link-local (with the instance metadata service), unspecified, multicast,
//   reserved and documentation ranges; never allowed (decided 2026-11-25).

export type AddressClass = "public" | "private" | "blocked";

const blocked = new BlockList();
// IPv4
blocked.addSubnet("0.0.0.0", 8, "ipv4");          // "this network", unspecified
blocked.addSubnet("169.254.0.0", 16, "ipv4");     // link-local, incl. 169.254.169.254 (instance metadata)
blocked.addSubnet("192.0.0.0", 24, "ipv4");       // IETF protocol assignments
blocked.addSubnet("192.0.2.0", 24, "ipv4");       // documentation
blocked.addSubnet("198.18.0.0", 15, "ipv4");      // benchmarking
blocked.addSubnet("198.51.100.0", 24, "ipv4");    // documentation
blocked.addSubnet("203.0.113.0", 24, "ipv4");     // documentation
blocked.addSubnet("224.0.0.0", 4, "ipv4");        // multicast
blocked.addSubnet("240.0.0.0", 4, "ipv4");        // reserved, incl. 255.255.255.255
blocked.addSubnet("192.88.99.0", 24, "ipv4");     // former 6to4 relay anycast (RFC 7526)
// IPv6
blocked.addAddress("::", "ipv6");                 // unspecified
blocked.addSubnet("fe80::", 10, "ipv6");          // link-local
blocked.addAddress("fd00:ec2::254", "ipv6");      // instance metadata over IPv6 (inside fc00::/7)
blocked.addSubnet("ff00::", 8, "ipv6");           // multicast
blocked.addSubnet("2001:db8::", 32, "ipv6");      // documentation
blocked.addSubnet("fec0::", 10, "ipv6");          // site-local, deprecated (RFC 3879)
// IPv6 ranges with an IPv4 address inside that the meter doesn't translate (review M-18): blocked
// whole, so ::7f00:1 or 2002:7f00:1:: can't stand in for 127.0.0.1. (::1 is checked before these.)
blocked.addSubnet("::", 96, "ipv6");              // IPv4-compatible, deprecated (RFC 4291 2.5.5.1)
blocked.addSubnet("::ffff:0:0:0", 96, "ipv6");    // IPv4-translated (RFC 2765)
blocked.addSubnet("64:ff9b:1::", 48, "ipv6");     // local-use IPv4/IPv6 translation (RFC 8215)
blocked.addSubnet("2002::", 16, "ipv6");          // 6to4 (RFC 3056)
blocked.addSubnet("2001::", 32, "ipv6");          // Teredo (RFC 4380)

const priv = new BlockList();
priv.addSubnet("10.0.0.0", 8, "ipv4");
priv.addSubnet("172.16.0.0", 12, "ipv4");
priv.addSubnet("192.168.0.0", 16, "ipv4");
priv.addSubnet("100.64.0.0", 10, "ipv4");         // carrier-grade NAT
priv.addSubnet("127.0.0.0", 8, "ipv4");           // loopback
priv.addAddress("::1", "ipv6");                   // loopback
priv.addSubnet("fc00::", 7, "ipv6");              // unique local

/** The IPv4 address inside an IPv4-mapped (::ffff:a.b.c.d) or NAT64 (64:ff9b::/96) IPv6 address. */
function embeddedIpv4(ip: string): string | undefined {
  const lower = ip.toLowerCase();
  const m = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (m) return m[1];
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return undefined;
}

export function classifyAddress(ip: string): AddressClass {
  const bare = ip.replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (family === 0) return "blocked";
  if (family === 6) {
    const v4 = embeddedIpv4(bare);
    if (v4) return classifyAddress(v4);
  }
  const type = family === 4 ? "ipv4" : "ipv6";
  if (family === 6 && loop.check(bare, "ipv6")) return "private"; // ::1, inside ::/96 below
  if (blocked.check(bare, type)) return "blocked";
  if (priv.check(bare, type)) return "private";
  return "public";
}

/**
 * What a request may reach besides public addresses:
 * - "public": nothing else;
 * - "private": private ranges and loopback (only for the one ALLOWED_PRIVATE_TARGET);
 * - "loopback": loopback only (a local development run off EC2, for local test receivers).
 * Blocked addresses are never allowed.
 */
export type Reach = "public" | "private" | "loopback";

const loop = new BlockList();
loop.addSubnet("127.0.0.0", 8, "ipv4");
loop.addAddress("::1", "ipv6");

export function isLoopback(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (family === 6) {
    const v4 = embeddedIpv4(bare);
    if (v4) return isLoopback(v4);
  }
  return family !== 0 && loop.check(bare, family === 4 ? "ipv4" : "ipv6");
}

export function addressAllowed(ip: string, reach: Reach): boolean {
  const c = classifyAddress(ip);
  if (c === "public") return true;
  if (c === "blocked") return false;
  return reach === "private" || (reach === "loopback" && isLoopback(ip));
}
