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
    expect(NOT_FOUND_PAGE).not.toMatch(/\sstyle=|\sonclick=|https?:\/\//);
  });
});
