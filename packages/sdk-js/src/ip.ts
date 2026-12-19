export type HeaderSource =
  | { get(name: string): string | null }
  | Readonly<Record<string, string | string[] | undefined>>;

export interface IpOptions {
  readonly trustedProxyDepth: number;
  readonly clientIpHeader?: string | undefined;
  /** The TCP peer address when the runtime exposes it (Node). */
  readonly remoteAddress?: string | undefined;
}

export interface IpResult {
  readonly ip: string;
  readonly source: "platform-header" | "x-forwarded-for" | "remote-address" | "unknown";
  /** Present when the configuration looks wrong; surfaced by `gatekeeper doctor`. */
  readonly warning?: string;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6 = /^[0-9a-fA-F:]+(%[\w.]+)?$/;

/** Edge-runtime safe (no node:net). Accepts "1.2.3.4", "1.2.3.4:5678", "[::1]:80", "::ffff:1.2.3.4". */
export function normaliseIp(raw: string): string | null {
  let v = raw.trim();
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    if (end === -1) return null;
    v = v.slice(1, end);
  } else if (v.includes(".") && v.includes(":") && !v.toLowerCase().startsWith("::ffff:")) {
    v = v.slice(0, v.lastIndexOf(":")); // ipv4:port
  }
  if (v.toLowerCase().startsWith("::ffff:") && IPV4.test(v.slice(7))) v = v.slice(7);
  if (IPV4.test(v)) return v;
  if (v.includes(":") && IPV6.test(v) && v.length <= 45) return v.toLowerCase();
  return null;
}

function header(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get(n: string): string | null }).get(name) ?? undefined;
  }
  const record = headers as Readonly<Record<string, string | string[] | undefined>>;
  const value = record[name.toLowerCase()] ?? record[name];
  return Array.isArray(value) ? value.join(",") : value;
}

/**
 * Picks the client IP.
 *  - platform header (if configured and valid) wins.
 *  - with trustedProxyDepth = N, the client is the Nth entry from the RIGHT of X-Forwarded-For,
 *    because each trusted proxy appends the address it saw. Anything to the left is client-controlled.
 *  - with depth 0, X-Forwarded-For is ignored entirely (cannot be spoofed).
 */
export function resolveClientIp(headers: HeaderSource, options: IpOptions): IpResult {
  const remote = options.remoteAddress === undefined ? null : normaliseIp(options.remoteAddress);

  if (options.clientIpHeader !== undefined) {
    const raw = header(headers, options.clientIpHeader);
    const ip = raw === undefined ? null : normaliseIp(raw.split(",")[0] ?? "");
    if (ip !== null) return { ip, source: "platform-header" };
  }

  const depth = options.trustedProxyDepth;
  if (depth > 0) {
    const xff = header(headers, "x-forwarded-for");
    if (xff !== undefined && xff.trim() !== "") {
      const entries = xff
        .split(",")
        .map((e) => e.trim())
        .filter((e) => e !== "");
      const picked = entries[entries.length - depth];
      const ip = picked === undefined ? null : normaliseIp(picked);
      if (ip !== null) return { ip, source: "x-forwarded-for" };
      if (entries.length < depth) {
        const fallback = remote ?? "unknown";
        return {
          ip: fallback,
          source: remote === null ? "unknown" : "remote-address",
          warning: `trustedProxyDepth is ${String(depth)} but X-Forwarded-For has only ${String(entries.length)} entries; the depth is probably too high`,
        };
      }
    }
    if (remote !== null) {
      return {
        ip: remote,
        source: "remote-address",
        warning: `trustedProxyDepth is ${String(depth)} but no usable X-Forwarded-For was received; check the proxy sets it`,
      };
    }
  }

  if (remote !== null) return { ip: remote, source: "remote-address" };
  return {
    ip: "unknown",
    source: "unknown",
    warning:
      "could not determine the client IP; every request will share one bucket. Set trustedProxyDepth or clientIpHeader",
  };
}
