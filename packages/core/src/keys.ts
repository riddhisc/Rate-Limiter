import { createHash } from "node:crypto";
import type { LimiterKeys } from "./types.js";

export type SubjectType = "ip" | "api_key" | "user" | "composite";

const DOTTED_IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** The eight 16-bit groups of an IPv6 address, or null when it does not parse. */
function ipv6Groups(addr: string): number[] | null {
  let a = addr;
  const lastColon = a.lastIndexOf(":");
  const tailText = a.slice(lastColon + 1);
  if (tailText.includes(".")) {
    // An embedded IPv4 address (::ffff:1.2.3.4) stands for the last two groups.
    const m = DOTTED_IPV4.exec(tailText);
    if (m === null) return null;
    const [o1 = 0, o2 = 0, o3 = 0, o4 = 0] = m.slice(1).map(Number);
    if ([o1, o2, o3, o4].some((n) => n > 255)) return null;
    a = `${a.slice(0, lastColon + 1)}${((o1 << 8) | o2).toString(16)}:${((o3 << 8) | o4).toString(16)}`;
  }
  if (!/^[0-9a-f:]+$/.test(a) || a.includes(":::")) return null;
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] === "" ? [] : (halves[0] ?? "").split(":");
  const tail = halves.length === 2 && halves[1] !== "" ? (halves[1] ?? "").split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [
    ...head,
    ...new Array<string>(halves.length === 2 ? missing : 0).fill("0"),
    ...tail,
  ];
  if (groups.length !== 8 || groups.some((g) => g.length < 1 || g.length > 4)) return null;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * Group IPv6 addresses by their /64 prefix. A single home or mobile connection
 * is usually handed a whole /64, so counting each address separately would let
 * one client dodge a limit by rotating through billions of addresses.
 * An IPv4-mapped address is the same client as the plain IPv4 address, in whatever way it is
 * written (::ffff:1.2.3.4, ::ffff:102:304, 0:0:0:0:0:ffff:1.2.3.4), so it is rewritten to
 * the IPv4 form. IPv4 and anything that does not parse are returned as-is.
 */
export function limiterIp(value: string): string {
  const v = value.trim().toLowerCase();
  if (!v.includes(":")) return value;
  const zone = v.indexOf("%");
  const groups = ipv6Groups(zone === -1 ? v : v.slice(0, zone));
  if (groups === null) return value;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const hi = groups[6] ?? 0;
    const lo = groups[7] ?? 0;
    return `${String(hi >> 8)}.${String(hi & 255)}.${String(lo >> 8)}.${String(lo & 255)}`;
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

/** Hash tag content: all keys of one subject land in the same Redis Cluster slot. */
export function subjectTag(projectId: string, type: SubjectType, value: string): string {
  const subject = type === "ip" ? limiterIp(value) : value;
  const digest = createHash("sha256").update(`${type}\u0000${subject}`).digest("hex").slice(0, 32);
  return `${projectId}:${digest}`;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function buildKeys(tag: string, ruleId: string, quotaPeriod: string): LimiterKeys {
  if (!SAFE_ID.test(ruleId)) throw new Error(`unsafe rule id: ${ruleId}`);
  if (!SAFE_ID.test(quotaPeriod)) throw new Error(`unsafe quota period: ${quotaPeriod}`);
  return {
    state: `gk:{${tag}}:rl:${ruleId}`,
    ban: `gk:{${tag}}:ban`,
    viol: `gk:{${tag}}:viol`,
    quota: `gk:{${tag}}:quota:${ruleId}:${quotaPeriod}`,
  };
}

/** UTC calendar-month quota period, e.g. "202612", and the instant it resets. */
export function monthlyPeriod(nowMs: number): { key: string; resetsAtMs: number } {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  return {
    key: `${String(year)}${String(month + 1).padStart(2, "0")}`,
    resetsAtMs: Date.UTC(year, month + 1, 1),
  };
}
