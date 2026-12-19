import { Redis } from "ioredis";
import {
  hashApiKey,
  LiveConfig,
  parseApiKey,
  RedisLimiter,
  writeKeyProjection,
} from "@riddhisc/gatekeeper-core";
import { AuthFailureGuard } from "./auth-guard.js";
import { KeyAuthenticator } from "./auth.js";
import { TurnstileVerifier } from "./challenge.js";
import { CheckService } from "./check-service.js";
import { StaticProjectDirectory } from "./config.js";
import { DecisionsService } from "./decisions.js";
import { StreamEventPublisher } from "./events.js";
import { IoRedisClient } from "./ioredis-client.js";
import { Metrics } from "./metrics.js";
import { buildServer } from "./server.js";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`missing required env var ${name}`);
  return v;
}

const metrics = new Metrics();
const redisRaw = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  connectTimeout: 2000,
  commandTimeout: 100,
});
const redis = new IoRedisClient(redisRaw);
// enableOfflineQueue is off (hot path must fail fast), so wait for the first connection before startup commands.
if (redisRaw.status !== "ready") {
  await new Promise<void>((resolve) => {
    redisRaw.once("ready", () => {
      resolve();
    });
  });
}
const limiter = new RedisLimiter({ redis });
const bootstrap = StaticProjectDirectory.fromFile(
  process.env.RULES_FILE ?? "config/rules.example.json",
);
// Rules published by the control plane (Redis) win; the rules file only bootstraps local dev.
const projects = new LiveConfig({
  redis,
  bootstrap,
  pollMs: Number(process.env.CONFIG_POLL_MS ?? 5000),
  onError: (error) => {
    console.warn("[config]", error);
  },
});

const service = new CheckService({
  limiter,
  challengeSecret: requireEnv("CHALLENGE_SECRET"),
  metrics,
  events: new StreamEventPublisher(redis, metrics),
  guestCeiling: {
    limit: Number(process.env.GUEST_CEILING_PER_MINUTE ?? 600),
    windowMs: 60_000,
  },
});

const auth = new KeyAuthenticator({ redis, pepper: requireEnv("KEY_PEPPER") });

// Decision reads get their own Redis connection so a read can never queue ahead of a /v1/check command.
const publicProject =
  process.env.DECISIONS_PUBLIC_PROJECT ?? process.env.BOOTSTRAP_PROJECT_ID ?? "demo";
const readRedis = redisRaw.duplicate({
  commandTimeout: 300,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
});
readRedis.on("error", () => undefined); // a failed read connection only disables this endpoint
const clientIpHeader = process.env.DECISIONS_CLIENT_IP_HEADER;
// One definition of "who is the client", shared by the public decisions feed and the auth throttle.
const clientIp = {
  ...(clientIpHeader === undefined || clientIpHeader === "" ? {} : { header: clientIpHeader }),
  proxyDepth: Number(process.env.DECISIONS_PROXY_DEPTH ?? 1),
};
const opsToken = process.env.METRICS_TOKEN?.trim();
// In production a missing token fails closed: /metrics is refused and /readyz shows only the status.
const production = process.env.NODE_ENV === "production";
if (opsToken === undefined || opsToken === "") {
  console.warn(
    production
      ? "[ops] METRICS_TOKEN is not set in production: /metrics is refused and /readyz hides its detail until it is set"
      : "[ops] METRICS_TOKEN is not set: /metrics and /readyz details are open (development only)",
  );
}
const authGuard = {
  guard: new AuthFailureGuard({
    limit: Number(process.env.AUTH_FAILURE_LIMIT ?? 20),
    windowMs: Number(process.env.AUTH_FAILURE_WINDOW_MS ?? 60_000),
  }),
  client: clientIp,
};
const decisions = new DecisionsService({
  redis: { command: (...args) => readRedis.call(String(args[0]), ...args.slice(1).map(String)) },
  auth,
  metrics,
  pepper: requireEnv("KEY_PEPPER"),
  publicProject,
  client: clientIp,
});

// Human checks are optional: without a Turnstile secret the verify route is simply not served.
const turnstileSecret = process.env.TURNSTILE_SECRET?.trim();
const challenge =
  turnstileSecret === undefined || turnstileSecret === ""
    ? undefined
    : {
        auth,
        projects,
        verifier: new TurnstileVerifier({ secret: turnstileSecret }),
        challengeSecret: requireEnv("CHALLENGE_SECRET"),
        metrics,
      };

const app = buildServer({
  redis,
  metrics,
  service,
  projects,
  auth,
  decisions,
  authGuard,
  ...(opsToken === undefined || opsToken === "" ? {} : { opsToken }),
  opsTokenRequired: production,
  ...(challenge === undefined ? {} : { challenge }),
  configLoaded: () => projects.size > 0 || bootstrap.size > 0,
});

// Demo deployments: Key Value can restart empty, so re-register one known key on every boot.
const bootstrapKey = process.env.BOOTSTRAP_API_KEY?.trim();
if (bootstrapKey !== undefined && bootstrapKey !== "") {
  await writeKeyProjection(redis, hashApiKey(bootstrapKey, requireEnv("KEY_PEPPER")), {
    keyId: "bootstrap",
    projectId: process.env.BOOTSTRAP_PROJECT_ID ?? "demo",
    scopes: ["check"],
    status: "active",
  });
  app.log.info(
    { keyLength: bootstrapKey.length, validFormat: parseApiKey(bootstrapKey) !== null },
    "bootstrap key registered",
  );
} else {
  app.log.warn("BOOTSTRAP_API_KEY is empty, no demo key registered");
}

// Second public key for the website's live replay: it can read masked demo decisions and cannot call /v1/check.
const readKey = process.env.BOOTSTRAP_READ_KEY?.trim();
if (readKey !== undefined && readKey !== "") {
  await writeKeyProjection(redis, hashApiKey(readKey, requireEnv("KEY_PEPPER")), {
    keyId: "bootstrap-read",
    projectId: publicProject,
    scopes: ["decisions:read"],
    status: "active",
  });
}

await projects.start();
await auth.subscribeToInvalidations((error) => {
  app.log.warn({ err: error }, "key invalidation message ignored");
});
await limiter.warm().catch((error: unknown) => {
  app.log.warn({ err: error }, "could not preload Lua scripts; will load lazily");
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3001) });

const shutdown = (): void => {
  projects.stop();
  readRedis.disconnect();
  void app.close().then(() => {
    redisRaw.disconnect();
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
