import { lookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";

/**
 * Alert webhooks call URLs that tenants type in. Without a guard a tenant could point one at
 * `http://169.254.169.254/` (cloud metadata), `http://localhost:6379/` or a private service and read
 * or poke things only the server can reach. This module decides whether a URL is safe to call.
 */

export class UnsafeUrlError extends Error {}

/** Resolves a hostname to every address it points at. Injected so tests need no network. */
export type Resolver = (hostname: string) => Promise<readonly string[]>;

export const systemResolver: Resolver = async (hostname) =>
  (await lookup(hostname, { all: true })).map((r) => r.address);

const v4Blocked: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, includes the cloud metadata address
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes broadcast
];

const v4ToInt = (ip: string): number =>
  ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);

function inV4(ip: string, base: string, bits: number): boolean {
  const size = 2 ** (32 - bits);
  const start = Math.floor(v4ToInt(base) / size) * size;
  const n = v4ToInt(ip);
  return n >= start && n < start + size;
}

/** Expands an IPv6 address to eight 16-bit groups. */
function groupsOf(ip: string): number[] {
  const withoutZone = ip.split("%")[0] ?? ip;
  let text = withoutZone;
  const tailV4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tailV4?.[1] !== undefined && isIPv4(tailV4[1])) {
    const n = v4ToInt(tailV4[1]);
    text =
      text.slice(0, -tailV4[1].length) +
      `${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const fill = tail === undefined ? 0 : Math.max(8 - left.length - right.length, 0);
  return [...left, ...Array<string>(fill).fill("0"), ...right].map((g) => parseInt(g || "0", 16));
}

/** True only for addresses on the public internet. Anything unparseable counts as unsafe. */
export function isPublicIp(ip: string): boolean {
  if (isIPv4(ip)) return !v4Blocked.some(([base, bits]) => inV4(ip, base, bits));
  if (!isIPv6(ip)) return false;
  const g = groupsOf(ip);
  if (g.length !== 8 || g.some((x) => Number.isNaN(x))) return false;
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, hi = 0, lo = 0] = g;
  const allZeroUntilSix = a === 0 && b === 0 && c === 0 && d === 0 && e === 0;
  // ::, ::1, and IPv4-compatible or IPv4-mapped forms: judge by the embedded IPv4 address.
  if (allZeroUntilSix && (f === 0 || f === 0xffff)) {
    if (f === 0 && hi === 0 && lo <= 1) return false;
    return isPublicIp(
      `${String(hi >> 8)}.${String(hi & 255)}.${String(lo >> 8)}.${String(lo & 255)}`,
    );
  }
  if (a === 0x64 && b === 0xff9b) return false; // NAT64 prefix: could reach private IPv4 hosts
  if ((a & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((a & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((a & 0xff00) === 0xff00) return false; // multicast
  if (a === 0x2001 && b === 0x0db8) return false; // documentation
  if (a === 0x2002) return false; // 6to4: embeds an IPv4 address we do not unpack
  return true;
}

export interface UrlGuardOptions {
  /** Allow plain http. Off by default: webhooks and Slack both support https. */
  readonly allowHttp?: boolean;
  readonly resolve?: Resolver;
}

/**
 * Throws UnsafeUrlError unless the URL is https, has no embedded credentials, and every address
 * its host resolves to is public. Resolution is checked here and again by the caller's own lookup,
 * so a hostname that flips to a private address between the two is a residual risk. Redirects must
 * be refused by the caller (HttpNotifier does), so a public host cannot bounce a request inward.
 */
export async function assertPublicUrl(raw: string, options: UrlGuardOptions = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("not a valid URL");
  }
  const okScheme =
    url.protocol === "https:" || (options.allowHttp === true && url.protocol === "http:");
  if (!okScheme) throw new UnsafeUrlError("only https URLs are allowed");
  if (url.username !== "" || url.password !== "")
    throw new UnsafeUrlError("URL must not contain credentials");

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    host === "" ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal")
  ) {
    throw new UnsafeUrlError("host is not public");
  }
  const addresses =
    isIPv4(host) || isIPv6(host) ? [host] : await (options.resolve ?? systemResolver)(host);
  if (addresses.length === 0) throw new UnsafeUrlError("host did not resolve");
  for (const address of addresses) {
    if (!isPublicIp(address)) throw new UnsafeUrlError("host resolves to a non-public address");
  }
  return url;
}
