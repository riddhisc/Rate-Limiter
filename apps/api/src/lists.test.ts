import { describe, expect, it } from "vitest";
import { ListMatcher } from "./lists.js";

describe("ListMatcher IPv6 grouping", () => {
  const entries = [{ type: "ip" as const, value: "2001:db8:1:2::5" }];
  it("a denied IPv6 address blocks its whole /64 when groupIpv6 is on", () => {
    const deny = new ListMatcher(entries, { groupIpv6: true });
    expect(deny.matches({ type: "ip", value: "2001:db8:1:2::5" })).toBe(true);
    expect(deny.matches({ type: "ip", value: "2001:db8:1:2:aaaa:bbbb:cccc:dddd" })).toBe(true);
    expect(deny.matches({ type: "ip", value: "2001:db8:1:3::5" })).toBe(false);
  });
  it("stays exact by default, as an allow list needs", () => {
    const allow = new ListMatcher(entries);
    expect(allow.matches({ type: "ip", value: "2001:db8:1:2::5" })).toBe(true);
    expect(allow.matches({ type: "ip", value: "2001:db8:1:2::6" })).toBe(false);
  });
  it("does not turn ::1 or :: into a rule that blocks all of IPv4", () => {
    const deny = new ListMatcher(
      [
        { type: "ip", value: "::1" },
        { type: "ip", value: "::" },
      ],
      { groupIpv6: true },
    );
    expect(deny.matches({ type: "ip", value: "8.8.8.8" })).toBe(false);
    expect(deny.matches({ type: "ip", value: "::ffff:8.8.8.8" })).toBe(false);
    expect(deny.matches({ type: "ip", value: "::1" })).toBe(true);
  });
  it("leaves IPv4 entries exact", () => {
    const deny = new ListMatcher([{ type: "ip", value: "203.0.113.7" }], { groupIpv6: true });
    expect(deny.matches({ type: "ip", value: "203.0.113.8" })).toBe(false);
  });
});

describe("ListMatcher", () => {
  const m = new ListMatcher([
    { type: "ip", value: "203.0.113.7" },
    { type: "ip", value: "10.0.0.0/8" },
    { type: "ip", value: "2001:db8::/32" },
    { type: "user", value: "u_bad" },
    { type: "api_key", value: "k_1" },
  ]);
  it("matches exact IPs, CIDRs, IPv6 and IPv4-mapped IPv6", () => {
    expect(m.matches({ type: "ip", value: "203.0.113.7" })).toBe(true);
    expect(m.matches({ type: "ip", value: "10.9.8.7" })).toBe(true);
    expect(m.matches({ type: "ip", value: "::ffff:10.1.1.1" })).toBe(true);
    expect(m.matches({ type: "ip", value: "2001:db8:1::5" })).toBe(true);
    expect(m.matches({ type: "ip", value: "11.0.0.1" })).toBe(false);
    expect(m.matches({ type: "ip", value: "not-an-ip" })).toBe(false);
  });
  it("matches users, keys and composite parts", () => {
    expect(m.matches({ type: "user", value: "u_bad" })).toBe(true);
    expect(m.matches({ type: "user", value: "u_ok" })).toBe(false);
    expect(
      m.matches({ type: "composite", value: "x", parts: { ip: "1.1.1.1", user: "u_bad" } }),
    ).toBe(true);
    expect(
      m.matches({ type: "composite", value: "x", parts: { ip: "1.1.1.1", user: "u_ok" } }),
    ).toBe(false);
  });
  it("rejects invalid entries at construction", () => {
    expect(() => new ListMatcher([{ type: "ip", value: "999.1.1.1" }])).toThrow();
  });
});
