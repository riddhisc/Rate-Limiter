import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { clientRouteKind, NOT_FOUND_PAGE } from "./client-routes.js";
import { ROUTE_TABLE } from "./route-table.js";

describe("client routes", () => {
  it("knows every screen and nothing else", () => {
    for (const [path, kind] of ROUTE_TABLE)
      expect([path, clientRouteKind(path)]).toEqual([path, kind]);
  });

  it("styles the 404 page with the app's own files only and links home", () => {
    expect(NOT_FOUND_PAGE).toContain('href="/"');
    expect(NOT_FOUND_PAGE).toContain('name="robots" content="noindex"');
    expect(NOT_FOUND_PAGE).not.toMatch(/<script(?![^>]*\ssrc=)/);
    // The only absolute address is the icon's SVG namespace inside its data: URL.
    const withoutIcon = NOT_FOUND_PAGE.replace(/<link rel="icon"[^>]*>/, "");
    expect(withoutIcon).not.toMatch(/\sstyle=|\sonclick=|https?:\/\//);
  });

  it("has one favicon: the app page, the 404 page and the site use the same icon", () => {
    const icon = (html: string): string | undefined =>
      /rel="icon"\s+href="([^"]+)"/.exec(html)?.[1];
    const read = (path: string): string =>
      readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
    const site = icon(read("site/index.html"));
    expect(typeof site).toBe("string");
    expect(icon(read("apps/dashboard/public/index.html"))).toBe(site);
    expect(icon(NOT_FOUND_PAGE)).toBe(site);
  });
});
