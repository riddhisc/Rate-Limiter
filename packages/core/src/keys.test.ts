import { describe, expect, it } from "vitest";
import { limiterIp, subjectTag } from "./keys.js";

describe("limiterIp", () => {
  it("groups IPv6 addresses by /64", () => {
    expect(limiterIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(limiterIp("2001:DB8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(limiterIp("2001:db8:1:2:0:0:0:9")).toBe("2001:db8:1:2::/64");
    expect(limiterIp("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(limiterIp("::1")).toBe("0:0:0:0::/64");
    expect(limiterIp("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });
  it("leaves IPv4, mapped IPv4 and junk alone", () => {
    expect(limiterIp("198.51.100.1")).toBe("198.51.100.1");
    expect(limiterIp("not-an-ip")).toBe("not-an-ip");
    expect(limiterIp("1:2:3")).toBe("1:2:3");
    expect(limiterIp("1::2::3")).toBe("1::2::3");
  });
});

describe("IPv4-mapped addresses", () => {
  it("are the same client as the plain IPv4 address", () => {
    expect(limiterIp("::ffff:198.51.100.1")).toBe("198.51.100.1");
    expect(limiterIp("::FFFF:198.51.100.1")).toBe("198.51.100.1");
    expect(limiterIp("::ffff:c633:6401")).toBe("198.51.100.1");
    expect(limiterIp("0:0:0:0:0:ffff:198.51.100.1")).toBe("198.51.100.1");
    expect(limiterIp("0:0:0:0:0:ffff:c633:6401")).toBe("198.51.100.1");
    expect(subjectTag("p", "ip", "::ffff:c633:6401")).toBe(subjectTag("p", "ip", "198.51.100.1"));
    expect(limiterIp("::ffff:300.1.1.1")).toBe("::ffff:300.1.1.1"); // not an address
    expect(subjectTag("p", "ip", "::ffff:198.51.100.1")).toBe(
      subjectTag("p", "ip", "198.51.100.1"),
    );
  });
});

describe("subjectTag", () => {
  it("shares a counter inside one /64 and separates different /64s", () => {
    const a = subjectTag("p", "ip", "2001:db8:1:2::1");
    expect(subjectTag("p", "ip", "2001:db8:1:2:ffff:eeee:dddd:cccc")).toBe(a);
    expect(subjectTag("p", "ip", "2001:db8:1:3::1")).not.toBe(a);
  });
  it("does not change IPv4 or non-ip subjects", () => {
    expect(subjectTag("p", "ip", "198.51.100.1")).toBe(subjectTag("p", "ip", "198.51.100.1"));
    expect(subjectTag("p", "user", "2001:db8:1:2::1")).not.toBe(
      subjectTag("p", "user", "2001:db8:1:2::2"),
    );
  });
});
