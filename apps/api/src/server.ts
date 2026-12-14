import Fastify, { type FastifyInstance } from "fastify";
import { limiterIp, type RedisClient } from "@riddhisc/gatekeeper-core";
import type { AuthFailureGuard } from "./auth-guard.js";
import {
  handleCheck,
  handleConnectionTest,
  handleRelease,
  problem,
  type HandlerDeps,
  type HttpResult,
} from "./handlers.js";
import {
  handleVerifyChallenge,
  type ChallengeDeps,
  type VerifyChallengeRequest,
} from "./challenge.js";
import { resolveClientIp, type ClientIpOptions, type DecisionsService } from "./decisions.js";
import { registerDocs } from "./docs.js";
import { opsAccess } from "./ops-access.js";
import {
  CheckRequestSchema,
  ReleaseRequestSchema,
  VerifyChallengeRequestSchema,
} from "./schemas.js";
import type { CheckRequest } from "./types.js";

export interface ServerDeps extends HandlerDeps {
  readonly redis: RedisClient;
  readonly configLoaded: () => boolean;
  /** Read-only view of recent public-demo decisions. Absent in deployments that do not enable it. */
  readonly decisions?: DecisionsService;
  /** Human-check verification. Absent when no challenge provider is configured: the route is then not served. */
  readonly challenge?: ChallengeDeps;
  /** Bearer token for `/metrics` and the detail in `/readyz`. Both stay open when it is not set, unless `opsTokenRequired`. */
  readonly opsToken?: string;
  /** Production setting: with no `opsToken`, refuse `/metrics` and hide the `/readyz` detail instead of leaving them open. */
  readonly opsTokenRequired?: boolean;
  /** Throttles clients that keep sending wrong API keys. Absent in tests and when switched off. */
  readonly authGuard?: { readonly guard: AuthFailureGuard; readonly client: ClientIpOptions };
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers.authorization"] },
    bodyLimit: 16 * 1024,
    // The data plane is called server-to-server by SDKs; client IPs arrive in the body, not headers.
    trustProxy: false,
  });

  const send = (
    reply: import("fastify").FastifyReply,
    r: HttpResult,
  ): import("fastify").FastifyReply => {
    for (const [k, v] of Object.entries(r.headers)) void reply.header(k, v);
    return reply.status(r.status).send(r.body ?? undefined);
  };

  const authGuard = deps.authGuard;
  if (authGuard !== undefined) {
    const GUARDED = new Set([
      "/v1/check",
      "/v1/check/release",
      "/v1/connection-test",
      "/v1/challenge/verify",
    ]);
    const addressOf = (request: import("fastify").FastifyRequest): string | null => {
      if (!GUARDED.has(request.url.split("?")[0] ?? "")) return null;
      const remote = request.socket.remoteAddress;
      const ip = resolveClientIp(request.headers, remote, authGuard.client);
      // Behind a proxy, falling back to the socket address means the proxy's own address, which
      // every visitor shares. Never throttle on that, or one bad client would block everyone.
      if (ip === "unknown" || (authGuard.client.proxyDepth > 0 && ip === remote)) return null;
      return limiterIp(ip);
    };
    app.addHook("onRequest", async (request, reply) => {
      const ip = addressOf(request);
      if (ip === null) return;
      const waitMs = authGuard.guard.blockedFor(ip);
      if (waitMs <= 0) return;
      deps.metrics.authFailures.inc({ reason: "throttled" });
      const r = problem(
        429,
        "too_many_auth_failures",
        "Too many failed authentication attempts",
        "Check the API key, then retry after the time given in Retry-After.",
      );
      return send(reply, {
        ...r,
        headers: { ...r.headers, "Retry-After": String(Math.ceil(waitMs / 1000)) },
      });
    });
    app.addHook("onResponse", (request, reply, done) => {
      if (reply.statusCode === 401) {
        const ip = addressOf(request);
        if (ip !== null) authGuard.guard.recordFailure(ip);
      }
      done();
    });
  }

  app.post("/v1/check", async (request, reply) => {
    const parsed = CheckRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return send(reply, problem(400, "invalid_request", "Invalid request", parsed.error.message));
    return send(
      reply,
      await handleCheck(deps, {
        authorization: request.headers.authorization,
        body: parsed.data as CheckRequest,
      }),
    );
  });

  app.post("/v1/check/release", async (request, reply) => {
    const parsed = ReleaseRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return send(reply, problem(400, "invalid_request", "Invalid request", parsed.error.message));
    return send(
      reply,
      await handleRelease(deps, {
        authorization: request.headers.authorization,
        lease: parsed.data.lease,
      }),
    );
  });

  const challenge = deps.challenge;
  if (challenge !== undefined) {
    app.post("/v1/challenge/verify", async (request, reply) => {
      const parsed = VerifyChallengeRequestSchema.safeParse(request.body);
      if (!parsed.success)
        return send(
          reply,
          problem(400, "invalid_request", "Invalid request", parsed.error.message),
        );
      return send(
        reply,
        await handleVerifyChallenge(challenge, {
          authorization: request.headers.authorization,
          body: parsed.data as VerifyChallengeRequest,
          // Lets Cloudflare compare the solver's address with the visitor's, when the subject is one.
          ...(parsed.data.subject.type === "ip" ? { remoteIp: parsed.data.subject.value } : {}),
        }),
      );
    });
  }

  app.post("/v1/connection-test", async (request, reply) => {
    const redisOk = await deps.redis.ping().then(
      () => true,
      () => false,
    );
    return send(
      reply,
      await handleConnectionTest(deps, { authorization: request.headers.authorization, redisOk }),
    );
  });

  const decisions = deps.decisions;
  if (decisions !== undefined) {
    app.get("/v1/decisions/recent", async (request, reply) =>
      send(
        reply,
        await decisions.recent({
          authorization: request.headers.authorization,
          query: request.query,
          clientIp: decisions.clientIp(request.headers, request.socket.remoteAddress),
        }),
      ),
    );
  }

  registerDocs(app);

  app.get("/healthz", () => ({ status: "ok" }));

  app.get("/readyz", async (request, reply) => {
    const redisOk = await deps.redis.ping().then(
      () => true,
      () => false,
    );
    const ready = redisOk && deps.configLoaded();
    // The status code is what load balancers need. Which dependency is down is only for operators.
    const detail =
      opsAccess(deps.opsToken, request.headers.authorization, deps.opsTokenRequired) !== "denied";
    return reply.status(ready ? 200 : 503).send(
      detail
        ? {
            ready,
            redis: redisOk ? "ok" : "down",
            config: deps.configLoaded() ? "loaded" : "missing",
          }
        : { ready },
    );
  });

  app.get("/metrics", async (request, reply) => {
    if (
      opsAccess(deps.opsToken, request.headers.authorization, deps.opsTokenRequired) === "denied"
    ) {
      void reply.header("www-authenticate", "Bearer");
      return send(
        reply,
        problem(401, "ops_token_required", "A bearer token is required for /metrics"),
      );
    }
    return reply.header("content-type", "text/plain; version=0.0.4").send(deps.metrics.render());
  });

  return app;
}
