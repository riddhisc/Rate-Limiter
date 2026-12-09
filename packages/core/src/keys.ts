import { createHash } from "node:crypto";
import type { LimiterKeys } from "./types.js";

export type SubjectType = "ip" | "api_key" | "user" | "composite";

/**
 * Group IPv6 addresses by their /64 prefix. A single home or mobile connection
 * is usually handed a whole /64, so counting each address separately would let
 * one client dodge a limit by rotating through billions of addresses.
 * An IPv4-mapped address (::ffff:1.2.3.4) is the same client as plain 1.2.3.4, so it is
 * rewritten to the IPv4 form. IPv4 and anything that does not parse are returned as-is.
 */
export function limiterIp(value: string): string {
  const v = value.trim().toLowerCase();
  if (v.startsWith("::ffff:")) {
    const rest = v.slice(7);
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(rest) ? rest : value;
  }
  if (!v.includes(":")) return value;
  const zone = v.indexOf("%");
  const addr = zone === -1 ? v : v.slice(0, zone);
  if (!/^[0-9a-f:]+$/.test(addr) || addr.includes(":::")) return value;
  const halves = addr.split("::");
  if (halves.length > 2) return value;
  const head = halves[0] === "" ? [] : (halves[0] ?? "").split(":");
  const tail = halves.length === 2 && halves[1] !== "" ? (halves[1] ?? "").split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return value;
  const groups = [
    ...head,
    ...new Array<string>(halves.length === 2 ? missing : 0).fill("0"),
    ...tail,
  ];
  if (groups.length !== 8 || groups.some((g) => g.length < 1 || g.length > 4)) return value;
  const first = groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16));
  return `${first.join(":")}::/64`;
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
