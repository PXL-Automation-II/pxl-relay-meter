import { createHash } from "node:crypto";

// The lecturer's services, built into the image (decision 72, security review C1). Outside a
// local development run the meter leases its budget, asks linkcheck and counts the receiver
// allowance only here: a student can't point it at a server of their own. A local development
// run (APP_ENV=dev, off AWS) may name another with SERVICES_URL, for tests.

/**
 * The CloudFront distribution in front of the lecturer's services (decision 74), live since
 * 2026-12-05: /budget/lease, /linkcheck and the receivers /r/<rid>/<name> are all on it. It
 * forwards only requests with x-amz-content-sha256 (POST and PUT) to the services' function
 * URL, which can't be called directly. A build with something other than an http(s) URL here
 * refuses to start outside a local development run.
 */
export const LECTURER_SERVICES_URL = "https://d2zns4lzagw7ij.cloudfront.net";

/**
 * The student's key travels in its own header, never in Authorization or a URL (decisions 73
 * and 74): CloudFront's origin access control signs the request to the services with
 * Authorization, and keeps a key out of URLs, logs and the relay's database.
 */
export const KEY_HEADER = "receiver-key";

/** The hex SHA-256 of a request body: CloudFront's origin access control needs it on every POST and PUT. */
export function contentSha256(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

/** The headers of a JSON POST or PUT to the lecturer's services, the key included. */
export function servicesHeaders(receiverKey: string, body: string): Record<string, string> {
  return { "content-type": "application/json", [KEY_HEADER]: receiverKey, "x-amz-content-sha256": contentSha256(body) };
}

/** The origin of a URL, or undefined when it isn't an http(s) URL. */
export function originOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : undefined;
  } catch {
    return undefined;
  }
}
