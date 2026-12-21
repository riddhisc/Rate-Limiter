import { describe, expect, it } from "vitest";
import { clientRouteKind } from "./client-routes.js";
import { ORG_ID, PROJECT_ID, ROUTE_TABLE } from "./route-table.js";

interface Paths {
  routeKind(pathname: string): "public" | "app" | null;
  safeReturnTo(value: unknown): string | null;
  signInPath(path: string): string;
  legacyHashToPath(hash: string): string | null;
  tokenFromHash(hash: string): string;
  projectPath(org: string, project: string, section?: string): string;
}

// The browser file is plain JavaScript with no types, so it is loaded by address and typed here.
const href = new URL("../public/paths.js", import.meta.url).href;
const paths = (await import(/* @vite-ignore */ href)) as Paths;

describe("the browser's path rules agree with the server's", () => {
  it("classify every path the same way", () => {
    for (const [path] of ROUTE_TABLE) {
      expect([path, paths.routeKind(path)]).toEqual([path, clientRouteKind(path)]);
    }
  });
});

describe("return-to safety", () => {
  const unsafe = [
    "//evil.com",
    "//evil.com/dashboard",
    "https://evil.com",
    "https://evil.com/dashboard",
    "http://localhost/dashboard",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,x",
    "/\\evil.com",
    "\\\\evil.com",
    "/dashboard\n/evil",
    "/dashboard\r\nLocation: https://evil.com",
    "/%2f%2fevil.com",
    "/sign-in", // a public screen is not a place to return to
    "/api/me",
    "/orgs/not-a-uuid",
    "dashboard",
    "",
    "/" + "a".repeat(400),
  ];
  it("rejects every open-redirect shape", () => {
    for (const value of unsafe) expect([value, paths.safeReturnTo(value)]).toEqual([value, null]);
    for (const value of [null, undefined, 5, {}, ["/dashboard"]])
      expect(paths.safeReturnTo(value)).toBeNull();
  });

  it("accepts a signed-in screen and keeps only its path", () => {
    expect(paths.safeReturnTo("/dashboard")).toBe("/dashboard");
    expect(paths.safeReturnTo(`/orgs/${ORG_ID}/audit`)).toBe(`/orgs/${ORG_ID}/audit`);
    expect(paths.safeReturnTo("/dashboard?x=1#frag")).toBe("/dashboard");
  });

  it("builds a sign-in address that carries only a safe return value", () => {
    expect(paths.signInPath("/dashboard")).toBe("/sign-in?return_to=%2Fdashboard");
    expect(paths.signInPath("https://evil.com")).toBe("/sign-in");
    expect(paths.signInPath("//evil.com")).toBe("/sign-in");
  });
});

describe("old hash links", () => {
  const TOKEN = "abcDEF123_-abcDEF123_-abcDEF123_-abcDEF1";
  it("go to the new paths", () => {
    const table: [string, string][] = [
      ["#/", "/"],
      ["#", "/"],
      ["#/welcome", "/"],
      ["#/try", "/demo"],
      ["#/login", "/sign-in"],
      ["#/signup", "/sign-up"],
      ["#/forgot", "/forgot-password"],
      ["#/security", "/account/security"],
      [`#/org/${ORG_ID}`, `/orgs/${ORG_ID}`],
      [`#/org/${ORG_ID}/p/${PROJECT_ID}`, `/orgs/${ORG_ID}/projects/${PROJECT_ID}`],
      [`#/verify?token=${TOKEN}`, `/verify-email#token=${TOKEN}`],
      [`#/reset?token=${TOKEN}`, `/reset-password#token=${TOKEN}`],
      ["#/verify", "/verify-email"],
      ["#/reset?token=", "/reset-password"],
    ];
    for (const [hash, to] of table)
      expect([hash, paths.legacyHashToPath(hash)]).toEqual([hash, to]);
  });

  it("never put the token in a path or a query, and ignore bad tokens", () => {
    const out = paths.legacyHashToPath(`#/reset?token=${TOKEN}`) ?? "";
    expect(out.split("#")[0]).not.toContain(TOKEN);
    expect(out).not.toContain("?");
    expect(paths.legacyHashToPath("#/reset?token=a<b>")).toBe("/reset-password");
    expect(paths.legacyHashToPath("#/reset?token=../../x")).toBe("/reset-password");
  });

  it("leave anything else alone", () => {
    for (const hash of ["", "x", "#/nothing", "#/org/not-a-uuid", `#/org/${ORG_ID}/x`, "#/org"])
      expect([hash, paths.legacyHashToPath(hash)]).toEqual([hash, null]);
  });

  it("reads a fragment token and rejects odd ones", () => {
    expect(paths.tokenFromHash(`#token=${TOKEN}`)).toBe(TOKEN);
    expect(paths.tokenFromHash("#token=a b")).toBe("");
    expect(paths.tokenFromHash("")).toBe("");
    expect(paths.tokenFromHash("#other=1")).toBe("");
  });

  it("builds project addresses", () => {
    expect(paths.projectPath(ORG_ID, PROJECT_ID)).toBe(`/orgs/${ORG_ID}/projects/${PROJECT_ID}`);
    expect(paths.projectPath(ORG_ID, PROJECT_ID, "rules")).toBe(
      `/orgs/${ORG_ID}/projects/${PROJECT_ID}/rules`,
    );
  });
});
