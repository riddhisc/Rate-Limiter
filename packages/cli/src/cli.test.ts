import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { run } from "./cli.js";
import type { FetchLike, Io } from "./io.js";

let dir: string;
let lines: string[];
let errs: string[];

const reply = (status: number, body: unknown) => ({
  status,
  text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
});

function io(
  fetch: FetchLike = () => Promise.reject(new Error("no network in this test")),
  env = {},
): Io {
  return {
    out: (l) => lines.push(l),
    err: (l) => errs.push(l),
    env,
    fetch,
    now: () => Date.UTC(2026, 0, 1),
  };
}

const text = (): string => lines.join("\n");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gk-cli-"));
  lines = [];
  errs = [];
});

describe("init and validate", () => {
  it("writes a starter file that validates", async () => {
    const file = join(dir, "rules.json");
    expect(await run(["init", "--out", file, "--project", "shop"], io())).toBe(0);
    const written = JSON.parse(await readFile(file, "utf8")) as { projects: { id: string }[] };
    expect(written.projects[0]?.id).toBe("shop");
    lines = [];
    expect(await run(["validate", file], io())).toBe(0);
    expect(text()).toContain("is valid: 2 rule(s)");
  });

  it("refuses to overwrite without --force", async () => {
    const file = join(dir, "rules.json");
    await writeFile(file, "{}");
    expect(await run(["init", "--out", file], io())).toBe(2);
    expect(errs.join("\n")).toContain("already exists");
    expect(await run(["init", "--out", file, "--force"], io())).toBe(0);
  });

  it("reports typos, duplicates and bad project fields", async () => {
    const file = join(dir, "bad.json");
    await writeFile(
      file,
      JSON.stringify({
        projects: [
          {
            id: "p",
            name: "p",
            version: 0,
            rules: [
              { id: "a", routes: ["/x"], algorithm: "fixed_window", limt: 5, limit: 5 },
              { id: "b", routes: ["/x"], algorithm: "fixed_window", limit: 5 },
              { id: "b", routes: ["/y"], algorithm: "fixed_window", limit: 5 },
            ],
          },
        ],
      }),
    );
    expect(await run(["validate", file], io())).toBe(1);
    const out = text();
    expect(out).toContain("limt: unknown field");
    expect(out).toContain("duplicate rule id");
    expect(out).toContain("version: must be a positive integer");
  });

  it("warns about dry-run rules and accepts a bare rule list", async () => {
    const file = join(dir, "list.json");
    await writeFile(
      file,
      JSON.stringify([
        { id: "a", routes: ["/x"], algorithm: "fixed_window", limit: 5, mode: "dry_run" },
      ]),
    );
    expect(await run(["validate", file], io())).toBe(0);
    expect(text()).toContain("dry_run mode");
  });

  it("rejects unknown commands, options and unreadable files with exit 2", async () => {
    expect(await run(["nope"], io())).toBe(2);
    expect(await run(["validate", "--bogus"], io())).toBe(2);
    expect(await run(["validate", join(dir, "missing.json")], io())).toBe(2);
    expect(await run([], io())).toBe(2);
    expect(await run(["--version"], io())).toBe(0);
  });
});

describe("simulate", () => {
  async function loginFile(): Promise<string> {
    const file = join(dir, "rules.json");
    await run(["init", "--out", file], io());
    lines = [];
    return file;
  }

  it("blocks the hammering client and spares the others", async () => {
    const file = await loginFile();
    expect(
      await run(["simulate", file, "--rule", "api-default", "--pattern", "attack", "--json"], io()),
    ).toBe(0);
    const result = JSON.parse(text()) as {
      blocked: number;
      perSubject: Record<string, { allowed: number; blocked: number }>;
    };
    expect(result.blocked).toBeGreaterThan(0);
    expect(result.perSubject["user-0"]?.blocked).toBeGreaterThan(0);
    expect(result.perSubject["user-1"]?.blocked).toBe(0);
  });

  it("asks which rule when there is more than one", async () => {
    const file = await loginFile();
    expect(await run(["simulate", file], io())).toBe(2);
    expect(errs.join("\n")).toContain("pick one with --rule");
  });

  it("replays a traffic file", async () => {
    const file = await loginFile();
    const traffic = join(dir, "t.json");
    await writeFile(
      traffic,
      JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ atMs: 1000 + i * 100, subject: "a" }))),
    );
    expect(await run(["simulate", file, "--rule", "login", "--traffic", traffic], io())).toBe(0);
    expect(text()).toContain("allowed 5");
    expect(text()).toContain("blocked 3");
  });

  it("rejects absurd sizes and bad numbers", async () => {
    const file = await loginFile();
    expect(await run(["simulate", file, "--rule", "login", "--rate", "100000"], io())).toBe(2);
    expect(await run(["simulate", file, "--rule", "login", "--rate", "-1"], io())).toBe(2);
    expect(await run(["simulate", file, "--rule", "login", "--pattern", "wild"], io())).toBe(2);
  });
});

describe("doctor", () => {
  const healthy: FetchLike = (url) => {
    if (url.endsWith("/healthz")) return Promise.resolve(reply(200, { status: "ok" }));
    if (url.endsWith("/readyz")) return Promise.resolve(reply(200, { ready: true }));
    return Promise.resolve(
      reply(200, {
        projectId: "demo",
        configVersion: 3,
        failMode: "open",
        trustedProxyDepth: 1,
        redis: "ok",
        serverTime: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      }),
    );
  };

  it("passes against a healthy API and never prints the key", async () => {
    expect(
      await run(["doctor", "--url", "https://api.example.com/", "--key", "gk_secret"], io(healthy)),
    ).toBe(0);
    expect(text()).toContain("accepted for project demo");
    expect(text()).toContain("Healthy");
    expect(text() + errs.join("")).not.toContain("gk_secret");
  });

  it("reads url and key from the environment", async () => {
    const env = { GATEKEEPER_API_URL: "https://api.example.com", GATEKEEPER_API_KEY: "k" };
    expect(await run(["doctor"], io(healthy, env))).toBe(0);
  });

  it("explains a rejected key", async () => {
    const fetch: FetchLike = (url) =>
      url.endsWith("/v1/connection-test")
        ? Promise.resolve(reply(401, { code: "invalid_api_key" }))
        : healthy(url);
    expect(
      await run(["doctor", "--url", "https://api.example.com", "--key", "bad"], io(fetch)),
    ).toBe(1);
    expect(text()).toContain("[FAIL] api key: rejected (401)");
  });

  it("stops early when the API cannot be reached", async () => {
    expect(await run(["doctor", "--url", "https://api.example.com", "--key", "k"], io())).toBe(1);
    expect(text()).toContain("[FAIL] reach the API");
    expect(text()).not.toContain("api key");
  });

  it("flags a down Redis and warns about plain http", async () => {
    const fetch: FetchLike = (url) =>
      url.endsWith("/readyz")
        ? Promise.resolve(reply(503, { ready: false, redis: "down", config: "loaded" }))
        : healthy(url);
    expect(await run(["doctor", "--url", "http://api.example.com", "--key", "k"], io(fetch))).toBe(
      1,
    );
    expect(text()).toContain("[warn] transport");
    expect(text()).toContain("redis down");
  });

  it("requires a url and a key", async () => {
    expect(await run(["doctor"], io())).toBe(2);
    expect(await run(["doctor", "--url", "ftp://x", "--key", "k"], io())).toBe(2);
  });
});
