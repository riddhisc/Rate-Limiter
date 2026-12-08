import { describe, expect, it } from "vitest";
import { HttpNotifier } from "./alerts.js";
import { UnsafeUrlError, assertPublicUrl, isPublicIp, type Resolver } from "./ssrf.js";

const resolveTo =
  (...addresses: string[]): Resolver =>
  () =>
    Promise.resolve(addresses);

describe("isPublicIp", () => {
  it.each([
    "127.0.0.1",
    "127.1.2.3",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "64:ff9b::7f00:1",
    "2001:db8::1",
    "ff02::1",
  ])("rejects %s", (ip) => {
    expect(isPublicIp(ip)).toBe(false);
  });

  it.each([
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "172.32.0.1",
    "2606:4700:4700::1111",
    "::ffff:8.8.8.8",
  ])("accepts %s", (ip) => {
    expect(isPublicIp(ip)).toBe(true);
  });

  it("treats text that is not an address as unsafe", () => {
    expect(isPublicIp("example.com")).toBe(false);
    expect(isPublicIp("")).toBe(false);
  });
});

describe("assertPublicUrl", () => {
  const ok = resolveTo("93.184.216.34");

  it("accepts an https URL that resolves to a public address", async () => {
    const url = await assertPublicUrl("https://hooks.example.com/alerts?x=1", { resolve: ok });
    expect(url.hostname).toBe("hooks.example.com");
  });

  it.each([
    ["http scheme", "http://hooks.example.com/x"],
    ["ftp scheme", "ftp://hooks.example.com/x"],
    ["file scheme", "file:///etc/passwd"],
    ["not a URL", "hello"],
    ["credentials", "https://user:pass@hooks.example.com/x"],
    ["localhost", "https://localhost/x"],
    ["localhost subdomain", "https://api.localhost/x"],
    ["internal suffix", "https://metadata.google.internal/x"],
    ["metadata address", "https://169.254.169.254/latest/meta-data"],
    ["loopback", "https://127.0.0.1:6379/"],
    ["private network", "https://10.1.2.3/"],
    ["IPv6 loopback", "https://[::1]/"],
    ["IPv4-mapped IPv6", "https://[::ffff:127.0.0.1]/"],
    ["decimal IPv4", "https://2130706433/"],
    ["hex IPv4", "https://0x7f000001/"],
    ["short IPv4", "https://127.1/"],
  ])("rejects %s", async (_label, raw) => {
    await expect(assertPublicUrl(raw, { resolve: ok })).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("rejects a public-looking name that resolves to a private address (DNS pointing inward)", async () => {
    await expect(
      assertPublicUrl("https://evil.example.com/x", { resolve: resolveTo("169.254.169.254") }),
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("rejects when any one of several resolved addresses is private", async () => {
    await expect(
      assertPublicUrl("https://mixed.example.com/x", {
        resolve: resolveTo("93.184.216.34", "10.0.0.7"),
      }),
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("rejects a host that does not resolve", async () => {
    await expect(
      assertPublicUrl("https://nowhere.example.com/x", { resolve: resolveTo() }),
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("allows plain http only when asked", async () => {
    await expect(
      assertPublicUrl("http://hooks.example.com/x", { resolve: ok, allowHttp: true }),
    ).resolves.toBeInstanceOf(URL);
  });
});

describe("HttpNotifier URL safety", () => {
  const event = {
    ruleId: "a1",
    projectId: "p1",
    name: "n",
    blocked: 5,
    total: 9,
    windowMinutes: 5,
    firedAt: 1,
  };

  it("never sends the request when the URL is unsafe", async () => {
    let calls = 0;
    const n = new HttpNotifier({
      fetch: () => {
        calls += 1;
        return Promise.resolve(new Response("ok"));
      },
    });
    await expect(
      n.send({ type: "slack", url: "https://169.254.169.254/x" }, event),
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(
      n.send({ type: "webhook", url: "http://localhost:6379/", secret: "s" }, event),
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(calls).toBe(0);
  });

  it("refuses redirects, so a public URL cannot bounce a request to an internal one", async () => {
    let redirect: string | undefined;
    const n = new HttpNotifier({
      urlGuard: () => Promise.resolve(),
      fetch: (_u, init) => {
        redirect = init?.redirect;
        return Promise.resolve(new Response("ok"));
      },
    });
    await n.send({ type: "slack", url: "https://hooks.slack.com/x" }, event);
    expect(redirect).toBe("error");
  });
});
