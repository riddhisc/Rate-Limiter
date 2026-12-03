import { describe, expect, it } from "vitest";
import { normaliseIp, resolveClientIp } from "./ip.js";

const h = (xff?: string, extra: Record<string, string> = {}): Record<string, string> => ({
  ...(xff === undefined ? {} : { "x-forwarded-for": xff }),
  ...extra,
});

describe("normaliseIp", () => {
  it("handles ports, brackets and IPv4-mapped IPv6", () => {
    expect(normaliseIp("1.2.3.4")).toBe("1.2.3.4");
    expect(normaliseIp("1.2.3.4:5678")).toBe("1.2.3.4");
    expect(normaliseIp("[2001:DB8::1]:443")).toBe("2001:db8::1");
    expect(normaliseIp("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(normaliseIp("999.1.1.1")).toBeNull();
    expect(normaliseIp("<script>")).toBeNull();
  });
});

describe("resolveClientIp", () => {
  it("ignores X-Forwarded-For at depth 0 so it cannot be spoofed", () => {
    const r = resolveClientIp(h("6.6.6.6"), { trustedProxyDepth: 0, remoteAddress: "10.0.0.9" });
    expect(r).toEqual({ ip: "10.0.0.9", source: "remote-address" });
  });

  it("takes the Nth entry from the right, ignoring client-supplied entries on the left", () => {
    // client sent a forged leftmost value; our one trusted proxy appended the real peer
    const r = resolveClientIp(h("6.6.6.6, 203.0.113.5"), {
      trustedProxyDepth: 1,
      remoteAddress: "10.0.0.1",
    });
    expect(r).toEqual({ ip: "203.0.113.5", source: "x-forwarded-for" });
    const two = resolveClientIp(h("6.6.6.6, 203.0.113.5, 10.1.1.1"), { trustedProxyDepth: 2 });
    expect(two.ip).toBe("203.0.113.5");
  });

  it("warns when depth is larger than the chain, and when the header is missing", () => {
    const tooDeep = resolveClientIp(h("203.0.113.5"), {
      trustedProxyDepth: 3,
      remoteAddress: "10.0.0.1",
    });
    expect(tooDeep.ip).toBe("10.0.0.1");
    expect(tooDeep.warning).toContain("too high");
    const missing = resolveClientIp(h(), { trustedProxyDepth: 1, remoteAddress: "10.0.0.1" });
    expect(missing.warning).toContain("no usable X-Forwarded-For");
  });

  it("prefers a configured platform header and falls back to unknown with a warning", () => {
    const cf = resolveClientIp(h("1.1.1.1", { "cf-connecting-ip": "198.51.100.7" }), {
      trustedProxyDepth: 1,
      clientIpHeader: "cf-connecting-ip",
    });
    expect(cf).toEqual({ ip: "198.51.100.7", source: "platform-header" });
    const none = resolveClientIp(h(), { trustedProxyDepth: 0 });
    expect(none).toMatchObject({ ip: "unknown", source: "unknown" });
    expect(none.warning).toBeTruthy();
  });

  it("works with Headers objects and rejects garbage entries", () => {
    const headers = new Headers({ "x-forwarded-for": "evil<>, not-an-ip" });
    expect(resolveClientIp(headers, { trustedProxyDepth: 1, remoteAddress: "10.0.0.2" }).ip).toBe(
      "10.0.0.2",
    );
    expect(
      resolveClientIp(new Headers({ "x-forwarded-for": "8.8.8.8" }), { trustedProxyDepth: 1 }).ip,
    ).toBe("8.8.8.8");
  });
});
