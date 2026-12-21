import { describe, expect, it } from "vitest";
import {
  allowedOriginsLine,
  canonicalOrigin,
  hostnameOf,
  isAllowedOrigin,
  parseLegacyHosts,
  parseOrigins,
} from "./origins.js";

const NEW = "https://gatekeeper-app.riddhichavan.com";
const OLD = "https://gatekeeper-dashboard.onrender.com";

describe("DASHBOARD_ORIGIN", () => {
  it("is empty when unset or blank", () => {
    expect(parseOrigins(undefined, true)).toEqual([]);
    expect(parseOrigins("", true)).toEqual([]);
    expect(parseOrigins("   ", true)).toEqual([]);
  });

  it("takes one address, as it always did", () => {
    expect(parseOrigins(OLD, true)).toEqual([OLD]);
    expect(canonicalOrigin(parseOrigins(OLD, true))).toBe(OLD);
  });

  it("takes a short list, tolerates spaces, and makes the first entry canonical", () => {
    const list = parseOrigins(` ${NEW} , ${OLD} `, true);
    expect(list).toEqual([NEW, OLD]);
    expect(canonicalOrigin(list)).toBe(NEW);
  });

  it("refuses anything that is not an exact origin", () => {
    for (const bad of [
      "https://*.riddhichavan.com",
      "*",
      "https://gatekeeper-app.riddhichavan.com/",
      "https://gatekeeper-app.riddhichavan.com/#/try",
      "https://gatekeeper-app.riddhichavan.com/path",
      "https://GATEKEEPER-APP.riddhichavan.com",
      "gatekeeper-app.riddhichavan.com",
      "https://user@gatekeeper-app.riddhichavan.com",
      "https://gatekeeper-app.riddhichavan.com:abc",
      "https://",
      `${NEW},`,
      `${NEW},,${OLD}`,
      `${NEW} ${OLD}`,
    ])
      expect(() => parseOrigins(bad, true)).toThrow(/DASHBOARD_ORIGIN/);
  });

  it("refuses duplicates and more than three entries", () => {
    expect(() => parseOrigins(`${NEW},${NEW}`, true)).toThrow(/twice/);
    expect(() =>
      parseOrigins(`${NEW},${OLD},https://a.example.com,https://b.example.com`, true),
    ).toThrow(/at most 3/);
  });

  it("requires https in production but allows http for local use", () => {
    expect(() => parseOrigins("http://gatekeeper-app.riddhichavan.com", true)).toThrow(/https/);
    expect(parseOrigins("http://localhost:3002", false)).toEqual(["http://localhost:3002"]);
  });

  it("matches only an exact entry: no look-alikes, other ports, other schemes or prefixes", () => {
    const list = parseOrigins(`${NEW},${OLD}`, true);
    expect(isAllowedOrigin(list, NEW)).toBe(true);
    expect(isAllowedOrigin(list, OLD)).toBe(true);
    for (const other of [
      `${NEW}.evil.example`,
      `https://evil.${NEW.slice(8)}`,
      `https://evil-${NEW.slice(8)}`,
      `${NEW}:8443`,
      NEW.replace("https", "http"),
      `${NEW}/`,
      "https://riddhichavan.com",
      "https://riddhisc.github.io",
      "null",
      "",
    ])
      expect([other, isAllowedOrigin(list, other)]).toEqual([other, false]);
  });
});

describe("the start-up line", () => {
  it("lists the allowed origins once, or says none are set", () => {
    expect(allowedOriginsLine(["https://a.example.com", "https://b.example.com"])).toBe(
      "write origin check: accepting https://a.example.com, https://b.example.com",
    );
    expect(allowedOriginsLine([])).toContain("no DASHBOARD_ORIGIN");
  });
});

describe("LEGACY_HOSTS", () => {
  const canonical = "https://gatekeeper-app.riddhichavan.com";
  it("is empty by default and parses exact host names", () => {
    expect(parseLegacyHosts(undefined, canonical)).toEqual([]);
    expect(parseLegacyHosts("", undefined)).toEqual([]);
    expect(parseLegacyHosts(" gatekeeper-dashboard.onrender.com ", canonical)).toEqual([
      "gatekeeper-dashboard.onrender.com",
    ]);
    expect(parseLegacyHosts("a.example.com,b.example.com", canonical)).toEqual([
      "a.example.com",
      "b.example.com",
    ]);
  });

  it("rejects anything that is not a plain lower-case host name", () => {
    for (const bad of [
      "https://old.example.com",
      "old.example.com:8080",
      "old.example.com/path",
      "*.example.com",
      "Old.Example.com",
      "old example.com",
      "-old.example.com",
      "user@old.example.com",
      "a.example.com,a.example.com",
      "a.example.com,b.example.com,c.example.com,d.example.com",
      "gatekeeper-app.riddhichavan.com",
    ])
      expect(() => parseLegacyHosts(bad, canonical)).toThrow();
    expect(() => parseLegacyHosts("old.example.com", undefined)).toThrow();
  });

  it("reads the host name of a Host header", () => {
    expect(hostnameOf("Old.Example.com:8080")).toBe("old.example.com");
    expect(hostnameOf("old.example.com")).toBe("old.example.com");
    expect(hostnameOf(undefined)).toBe("");
    expect(hostnameOf("[::1]:3000")).toBe("");
    expect(hostnameOf("x".repeat(300))).toBe("");
  });
});
