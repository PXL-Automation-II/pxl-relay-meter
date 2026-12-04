import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { Agent, fetch, type Dispatcher } from "undici";
import { addressAllowed } from "./addresses.ts";

// Outgoing HTTP with SSRF protection at connect time: the address check sits in the DNS
// lookup the connection itself uses, so the checked address is the one connected to
// (no window for DNS rebinding between check and connect). IP literals skip DNS and are
// checked before the request. Redirects are never followed.

export class AddressNotAllowedError extends Error {
  readonly code = "EADDRNOTALLOWED";
  readonly address: string;
  constructor(address: string) {
    super(`address not allowed: ${address}`);
    this.address = address;
  }
}

type LookupCallback = (err: Error | null, address: string | LookupAddress[], family?: number) => void;

function checkedLookup(allowPrivateTargets: boolean) {
  return (hostname: string, options: { all?: boolean; family?: number }, cb: LookupCallback) => {
    dnsLookup(hostname, { family: options.family ?? 0, all: true }, (err, addresses) => {
      if (err) return cb(err, []);
      const bad = addresses.find((a) => !addressAllowed(a.address, allowPrivateTargets));
      if (bad) return cb(new AddressNotAllowedError(bad.address), []);
      if (options.all) return cb(null, addresses);
      const first = addresses[0]!;
      return cb(null, first.address, first.family);
    });
  };
}

const agents = new Map<boolean, Dispatcher>();

function agentFor(allowPrivateTargets: boolean): Dispatcher {
  let a = agents.get(allowPrivateTargets);
  if (!a) {
    a = new Agent({ connect: { lookup: checkedLookup(allowPrivateTargets) } as never });
    agents.set(allowPrivateTargets, a);
  }
  return a;
}

/** Throws AddressNotAllowedError for an IP-literal host that isn't allowed. */
export function checkLiteralHost(url: URL, allowPrivateTargets: boolean): void {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !addressAllowed(host, allowPrivateTargets)) throw new AddressNotAllowedError(host);
}

export interface PostResult {
  status?: number;
  headers?: Headers;
  /** The first `maxBodyBytes` of the response body. */
  bodyStart?: string;
  error?: string;
  /** Set when the target address is not allowed; no request was sent. */
  blockedAddress?: string;
}

async function readStart(body: ReadableStream<Uint8Array> | null, max: number): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, max).toString("utf8");
}

export async function postChecked(
  url: string,
  opts: { headers: Record<string, string>; body: string; timeoutMs: number; allowPrivateTargets: boolean; maxBodyBytes: number },
): Promise<PostResult> {
  try {
    checkLiteralHost(new URL(url), opts.allowPrivateTargets);
    const res = await fetch(url, {
      method: "POST",
      headers: opts.headers,
      body: opts.body,
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs),
      dispatcher: agentFor(opts.allowPrivateTargets),
    });
    const bodyStart = await readStart(res.body as ReadableStream<Uint8Array> | null, opts.maxBodyBytes).catch(() => "");
    return { status: res.status, headers: res.headers as unknown as Headers, bodyStart };
  } catch (err) {
    const e = err as Error & { cause?: Error & { code?: string } };
    const blocked = err instanceof AddressNotAllowedError ? err : e.cause instanceof AddressNotAllowedError ? e.cause : undefined;
    if (blocked) return { blockedAddress: blocked.address, error: blocked.message };
    if (e.name === "TimeoutError" || e.cause?.name === "TimeoutError") return { error: `timeout after ${opts.timeoutMs} ms` };
    return { error: e.cause?.code ?? e.cause?.message ?? e.message };
  }
}

/**
 * At registration: refuses a URL whose host is, or resolves to, an address that isn't
 * allowed. A host that doesn't resolve (yet) is accepted; delivery time checks again.
 */
export async function checkHostAtRegistration(url: URL, allowPrivateTargets: boolean): Promise<string | undefined> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return addressAllowed(host, allowPrivateTargets) ? undefined : host;
  const addresses = await new Promise<LookupAddress[]>((resolve) =>
    dnsLookup(host, { all: true }, (err, a) => resolve(err ? [] : a)));
  return addresses.find((a) => !addressAllowed(a.address, allowPrivateTargets))?.address;
}
