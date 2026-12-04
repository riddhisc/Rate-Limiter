import { Redis } from "ioredis";
import {
  hashApiKey,
  LiveConfig,
  parseApiKey,
  RedisLimiter,
  writeKeyProjection,
} from "@gatekeeper/core";
import { KeyAuthenticator } from "./auth.js";
import { CheckService } from "./check-service.js";
import { StaticProjectDirectory } from "./config.js";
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
});

const auth = new KeyAuthenticator({ redis, pepper: requireEnv("KEY_PEPPER") });
const app = buildServer({
  redis,
  metrics,
  service,
  projects,
  auth,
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
  void app.close().then(() => {
    redisRaw.disconnect();
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
