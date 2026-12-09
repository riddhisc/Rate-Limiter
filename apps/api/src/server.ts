import Fastify, { type FastifyInstance } from "fastify";
import type { RedisClient } from "@gatekeeper/core";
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
import type { DecisionsService } from "./decisions.js";
import { registerDocs } from "./docs.js";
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

  app.get("/readyz", async (_request, reply) => {
    const redisOk = await deps.redis.ping().then(
      () => true,
      () => false,
    );
    const ready = redisOk && deps.configLoaded();
    return reply.status(ready ? 200 : 503).send({
      ready,
      redis: redisOk ? "ok" : "down",
      config: deps.configLoaded() ? "loaded" : "missing",
    });
  });

  app.get("/metrics", async (_request, reply) =>
    reply.header("content-type", "text/plain; version=0.0.4").send(deps.metrics.render()),
  );

  return app;
}
