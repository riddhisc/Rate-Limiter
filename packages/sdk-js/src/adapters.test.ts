import { describe, expect, it } from "vitest";
import { Gatekeeper } from "./client.js";
import {
  expressMiddleware,
  type ExpressLikeRequest,
  type ExpressLikeResponse,
} from "./adapters/express.js";
import { guard, withGatekeeper } from "./adapters/fetch.js";
import { protectAction } from "./adapters/actions.js";
import { rateLimitHeaders } from "./headers.js";
import { RateLimitError } from "./types.js";

const api =
  (decision: "allow" | "deny" | "challenge", extra: Record<string, unknown> = {}): typeof fetch =>
  () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          decision,
          reason: decision === "allow" ? "ok" : "rate_limited",
          limit: 5,
          remaining: decision === "allow" ? 4 : 0,
          resetMs: 30_000,
          retryAfterMs: decision === "allow" ? 0 : 12_300,
          policy: "5;w=60",
          ...extra,
        }),
        { status: 200 },
      ),
    );
const gkWith = (f: typeof fetch, opts: Partial<ConstructorParameters<typeof Gatekeeper>[0]> = {}) =>
  new Gatekeeper({ apiUrl: "http://gk", apiKey: "k", fetch: f, trustedProxyDepth: 1, ...opts });
const parseLease = (init?: RequestInit): string =>
  (JSON.parse(String(init?.body)) as { lease: string }).lease;

describe("rateLimitHeaders", () => {
  it("emits IETF headers and Retry-After rounded up", () => {
    const h = rateLimitHeaders({
      allowed: false,
      decision: "deny",
      reason: "rate_limited",
      limit: 5,
      remaining: 0,
      resetMs: 30_000,
      retryAfterMs: 12_300,
      source: "api",
      policy: "5;w=60",
    });
    expect(h).toEqual({
      "x-gatekeeper-source": "api",
      "ratelimit-limit": "5",
      "ratelimit-remaining": "0",
      "ratelimit-reset": "30",
      "ratelimit-policy": "5;w=60",
      "retry-after": "13",
    });
  });
});

describe("expressMiddleware", () => {
  function run(gk: Gatekeeper) {
    const mw = expressMiddleware(gk);
    const req: ExpressLikeRequest = {
      method: "post",
      url: "/api/login?x=1",
      headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.4" },
      socket: { remoteAddress: "10.0.0.1" },
    };
    const out = { status: 0, headers: {} as Record<string, string>, body: "", nextCalled: false };
    const res: ExpressLikeResponse = {
      statusCode: 200,
      setHeader(k, v) {
        out.headers[k] = v;
      },
      end(b) {
        out.status = res.statusCode;
        out.body = b ?? "";
      },
    };
    return new Promise<typeof out>((resolve) => {
      res.end = (b) => {
        out.status = res.statusCode;
        out.body = b ?? "";
        resolve(out);
      };
      mw(req, res, () => {
        out.nextCalled = true;
        resolve(out);
      });
    });
  }
  it("calls next() with headers when allowed", async () => {
    const out = await run(gkWith(api("allow")));
    expect(out.nextCalled).toBe(true);
    expect(out.headers["ratelimit-remaining"]).toBe("4");
  });
  it("answers a real 429 with Retry-After and a JSON body when denied", async () => {
    const out = await run(gkWith(api("deny")));
    expect(out.nextCalled).toBe(false);
    expect(out.status).toBe(429);
    expect(out.headers["retry-after"]).toBe("13");
    expect(JSON.parse(out.body)).toMatchObject({ error: "rate_limited", retryAfterSeconds: 13 });
  });
  it("sends the trusted-proxy IP and the route without the query string", async () => {
    let body: { subject: { value: string }; route: string; method: string } | undefined;
    await run(
      gkWith((_, init) => {
        body = JSON.parse(String(init?.body));
        return api("allow")("", undefined);
      }),
    );
    expect(body).toMatchObject({
      subject: { value: "203.0.113.4" },
      route: "/api/login",
      method: "POST",
    });
  });
  it("fail-closed returns 503", async () => {
    const out = await run(gkWith(() => Promise.reject(new Error("down")), { failMode: "closed" }));
    expect(out.status).toBe(503);
    expect(out.headers["retry-after"]).toBe("1");
  });
  it("releases a concurrency lease once when the response finishes or closes", async () => {
    const releases: string[] = [];
    const gk = gkWith((url, init) => {
      if (String(url).endsWith("/v1/check/release")) {
        releases.push(parseLease(init));
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return api("allow", { lease: "L1" })("", undefined);
    });
    const listeners = new Map<string, Array<() => void>>();
    const res: ExpressLikeResponse & { once: (ev: string, fn: () => void) => void } = {
      statusCode: 200,
      setHeader() {},
      end() {},
      once(ev, fn) {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
    };
    await new Promise<void>((resolve) => {
      expressMiddleware(gk)(
        { method: "GET", url: "/x", headers: { "x-forwarded-for": "203.0.113.4" } },
        res,
        () => resolve(),
      );
    });
    expect(releases).toEqual([]);
    for (const fn of listeners.get("finish") ?? []) fn();
    for (const fn of listeners.get("close") ?? []) fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(releases).toEqual(["L1"]);
  });
});

describe("fetch adapters (Next.js route handlers and middleware)", () => {
  const request = (headers: Record<string, string> = { "x-forwarded-for": "203.0.113.4" }) =>
    new Request("https://app.test/api/ai/chat", { method: "POST", headers });

  it("withGatekeeper returns 429 without running the handler when denied", async () => {
    let ran = false;
    const wrapped = withGatekeeper(gkWith(api("deny")), () => {
      ran = true;
      return new Response("ok");
    });
    const res = await wrapped(request(), {});
    expect(ran).toBe(false);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("13");
    expect(res.headers.get("ratelimit-limit")).toBe("5");
  });
  it("withGatekeeper passes through and adds RateLimit headers to the handler's response", async () => {
    const wrapped = withGatekeeper(
      gkWith(api("allow")),
      () => new Response("hello", { status: 201, headers: { "x-own": "1" } }),
    );
    const res = await wrapped(request(), {});
    expect(res.status).toBe(201);
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("x-own")).toBe("1");
    expect(res.headers.get("ratelimit-remaining")).toBe("4");
  });
  it("guard supports a custom subject and plan", async () => {
    let body: { subject: { type: string; value: string }; plan: string } | undefined;
    const gk = gkWith((_, init) => {
      body = JSON.parse(String(init?.body));
      return api("allow")("", undefined);
    });
    await guard(gk, request(), {
      subject: () => ({ type: "user", value: "u_42" }),
      plan: () => "pro",
    });
    expect(body).toMatchObject({ subject: { type: "user", value: "u_42" }, plan: "pro" });
  });
  it("warns once when the client IP cannot be determined", async () => {
    const seen: string[] = [];
    const gk = gkWith(api("allow"), { trustedProxyDepth: 0, onError: (e) => seen.push(e.code) });
    await guard(gk, request({}));
    await guard(gk, request({}));
    expect(seen).toEqual(["unknown_client_ip"]);
  });
  it("withGatekeeper releases a concurrency lease after a non-streaming response", async () => {
    const releases: string[] = [];
    const gk = gkWith((url, init) => {
      if (String(url).endsWith("/v1/check/release")) {
        releases.push(parseLease(init));
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return api("allow", { lease: "L2" })("", undefined);
    });
    const wrapped = withGatekeeper(gk, () => new Response(null, { status: 204 }));
    await wrapped(request(), {});
    expect(releases).toEqual(["L2"]);
  });
  it("withGatekeeper releases a concurrency lease when the handler throws", async () => {
    const releases: string[] = [];
    const gk = gkWith((url, init) => {
      if (String(url).endsWith("/v1/check/release")) {
        releases.push(parseLease(init));
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return api("allow", { lease: "L3" })("", undefined);
    });
    const wrapped = withGatekeeper(gk, () => {
      throw new Error("boom");
    });
    await expect(wrapped(request(), {})).rejects.toThrow("boom");
    expect(releases).toEqual(["L3"]);
  });
  it("withGatekeeper releases a concurrency lease when a streaming response ends or is cancelled", async () => {
    const releases: string[] = [];
    let nextLease = 0;
    const gk = gkWith((url, init) => {
      if (String(url).endsWith("/v1/check/release")) {
        releases.push(parseLease(init));
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      nextLease += 1;
      return api("allow", { lease: `S${nextLease}` })("", undefined);
    });
    const wrapped = withGatekeeper(
      gk,
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("chunk"));
              c.close();
            },
          }),
        ),
    );
    const res1 = await wrapped(request(), {});
    expect(releases).toEqual([]);
    expect(await res1.text()).toBe("chunk");
    expect(releases).toEqual(["S1"]);

    const res2 = await wrapped(request(), {});
    expect(releases).toEqual(["S1"]);
    await res2.body?.cancel();
    expect(releases).toEqual(["S1", "S2"]);
  });
});

describe("protectAction", () => {
  it("runs the action when allowed and throws RateLimitError when not", async () => {
    const run = (decision: "allow" | "deny") =>
      protectAction(gkWith(api(decision)), async (email: string) => `welcome ${email}`, {
        route: "/login",
        getHeaders: () => new Headers({ "x-forwarded-for": "203.0.113.4" }),
        subject: ({ ip, args }) => ({
          type: "composite",
          value: "",
          parts: { ip, email: args[0] },
        }),
      });
    expect(await run("allow")("a@b.c")).toBe("welcome a@b.c");
    const err = await run("deny")("a@b.c").catch((e: unknown) => e);
    expect(err).toBeTruthy();
    expect(err instanceof RateLimitError).toBe(true);
    expect((err as RateLimitError).retryAfterSeconds).toBe(13);
  });
});
