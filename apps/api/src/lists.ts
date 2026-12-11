import { BlockList, isIP } from "node:net";
import { limiterIp } from "@riddhisc/gatekeeper-core";
import type { ListEntry, Subject } from "./types.js";

/**
 * The /64 that holds ::, ::1 and every IPv4-mapped address. Node's BlockList treats an IPv4
 * address as inside it, so expanding a deny entry such as ::1 to its /64 would block all of IPv4.
 */
const ZERO_PREFIX = "0:0:0:0::/64";

function normaliseIp(value: string): string {
  return value.startsWith("::ffff:") && isIP(value.slice(7)) === 4 ? value.slice(7) : value;
}

export interface ListMatcherOptions {
  /**
   * Treat a single IPv6 address as its whole /64. Use it for deny lists: a client can freely move
   * between addresses inside its /64, so blocking one address would otherwise block nothing.
   * Leave it off for allow lists, where trusting a whole /64 would be too generous.
   */
  readonly groupIpv6?: boolean;
}

/** Pre-compiled allow/deny list. Build once per config version, not per request. */
export class ListMatcher {
  private readonly groupIpv6: boolean;
  private readonly ips = new BlockList();
  private readonly exact = new Map<string, Set<string>>();

  constructor(entries: readonly ListEntry[], options: ListMatcherOptions = {}) {
    this.groupIpv6 = options.groupIpv6 === true;
    for (const e of entries) {
      if (e.type === "ip") this.addIp(e.value);
      else this.addExact(e.type, e.value);
    }
  }

  matches(subject: Subject): boolean {
    const candidates: [string, string][] =
      subject.type === "composite"
        ? Object.entries(subject.parts ?? {})
        : [[subject.type, subject.value]];
    return candidates.some(([type, value]) => this.matchOne(type, value));
  }

  private matchOne(type: string, value: string): boolean {
    if (type === "ip") {
      const ip = normaliseIp(value);
      const family = isIP(ip);
      return family === 0 ? false : this.ips.check(ip, family === 4 ? "ipv4" : "ipv6");
    }
    return this.exact.get(type)?.has(value) ?? false;
  }

  private addExact(type: string, value: string): void {
    const set = this.exact.get(type) ?? new Set<string>();
    set.add(value);
    this.exact.set(type, set);
  }

  private addIp(value: string): void {
    const [addr = "", prefix] = value.split("/");
    const ip = normaliseIp(addr);
    const family = isIP(ip);
    if (family === 0) throw new Error(`invalid ip list entry: ${value}`);
    const kind = family === 4 ? "ipv4" : "ipv6";
    if (prefix === undefined && kind === "ipv6" && this.groupIpv6 && limiterIp(ip) !== ZERO_PREFIX)
      this.ips.addSubnet(ip, 64, kind);
    else if (prefix === undefined) this.ips.addAddress(ip, kind);
    else this.ips.addSubnet(ip, Number(prefix), kind);
  }
}
