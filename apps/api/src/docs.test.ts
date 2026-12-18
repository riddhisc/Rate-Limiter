import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { registerDocs } from "./docs.js";
import { buildOpenApiDocument } from "./openapi.js";

/**
 * The website renders a snapshot of the OpenAPI document and calls the API from the browser.
 * These tests keep both honest: the committed snapshot is what the API serves, and only the
 * site's origin gets CORS headers.
 */
const SITE_ORIGIN = "https://riddhisc.github.io";
const DEFAULT_SITE_URL = "https://riddhisc.github.io/Rate-Limiter/";
const snapshotPath = new URL("../../../site/assets/openapi.json", import.meta.url);

function app() {
  const server = Fastify({ logger: false });
  registerDocs(server);
  return server;
}

afterEach(() => {
  delete process.env.CORS_ORIGINS;
});

describe("OpenAPI snapshot", () => {
  it("is exactly what the API serves (run scripts/gen-openapi-snapshot.mjs if this fails)", () => {
    const committed: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    const built: unknown = JSON.parse(JSON.stringify(buildOpenApiDocument(DEFAULT_SITE_URL)));
    expect(committed).toEqual(built);
  });

  it("is served at /openapi.json with the same paths", async () => {
    const res = await app().inject({ method: "GET", url: "/openapi.json" });
    expect(res.statusCode).toBe(200);
    const served = res.json<{ paths: Record<string, unknown> }>();
    const committed = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
      paths: Record<string, unknown>;
    };
    expect(Object.keys(served.paths)).toEqual(Object.keys(committed.paths));
  });

  it("keeps the Render /docs explorer as a fallback", async () => {
    const res = await app().inject({ method: "GET", url: "/docs" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
  });
});

describe("CORS for the website", () => {
  it("lets the site origin read the OpenAPI document", async () => {
    const res = await app().inject({
      method: "GET",
      url: "/openapi.json",
      headers: { origin: SITE_ORIGIN },
    });
    expect(res.headers["access-control-allow-origin"]).toBe(SITE_ORIGIN);
    expect(res.headers.vary).toBe("Origin");
  });

  it("answers the preflight for the site origin with the headers Try it needs", async () => {
    const res = await app().inject({
      method: "OPTIONS",
      url: "/v1/check",
      headers: { origin: SITE_ORIGIN, "access-control-request-method": "POST" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(SITE_ORIGIN);
    expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, OPTIONS");
    expect(res.headers["access-control-allow-headers"]).toBe("authorization, content-type");
  });

  it.each([
    "https://evil.example",
    "http://riddhisc.github.io",
    "https://riddhisc.github.io.evil.example",
    "https://riddhisc.github.io/Rate-Limiter/",
    "null",
  ])("sends no CORS headers to %s", async (origin) => {
    const res = await app().inject({ method: "GET", url: "/openapi.json", headers: { origin } });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const pre = await app().inject({
      method: "OPTIONS",
      url: "/v1/check",
      headers: { origin, "access-control-request-method": "POST" },
    });
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
    expect(pre.statusCode).not.toBe(204);
  });

  it("sends no CORS headers when there is no Origin header (server-to-server)", async () => {
    const res = await app().inject({ method: "GET", url: "/openapi.json" });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("follows CORS_ORIGINS and drops the default when it is set", async () => {
    process.env.CORS_ORIGINS = "https://app.example.com";
    const server = app();
    const own = await server.inject({
      method: "GET",
      url: "/openapi.json",
      headers: { origin: "https://app.example.com" },
    });
    expect(own.headers["access-control-allow-origin"]).toBe("https://app.example.com");
    const site = await server.inject({
      method: "GET",
      url: "/openapi.json",
      headers: { origin: SITE_ORIGIN },
    });
    expect(site.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
