import type { Gatekeeper } from "../client.js";
import { resolveClientIp, type HeaderSource } from "../ip.js";
import type { SubjectInput } from "../types.js";

/** Resolves the IP and reports configuration problems once, so they show up in logs instead of silently merging users. */
export function clientIp(gk: Gatekeeper, headers: HeaderSource, remoteAddress?: string): string {
  const r = resolveClientIp(headers, {
    trustedProxyDepth: gk.trustedProxyDepth,
    clientIpHeader: gk.clientIpHeader,
    remoteAddress,
  });
  if (r.warning !== undefined) gk.warnOnce("unknown_client_ip", r.warning);
  return r.ip;
}

export const ipSubject = (ip: string): SubjectInput => ({ type: "ip", value: ip });
