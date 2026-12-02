import { Redis } from "ioredis";
import { RedisLimiter } from "@gatekeeper/core";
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
const limiter = new RedisLimiter({ redis });
const projects = StaticProjectDirectory.fromFile(process.env.RULES_FILE ?? "config/rules.example.json");

const service = new CheckService({
  limiter,
  challengeSecret: requireEnv("CHALLENGE_SECRET"),
  metrics,
  events: new StreamEventPublisher(redis, metrics),
});

const app = buildServer({
  redis,
  metrics,
  service,
  projects,
  auth: new KeyAuthenticator({ redis, pepper: requireEnv("KEY_PEPPER") }),
  configLoaded: () => projects.size > 0,
});

await limiter.warm().catch((error: unknown) => {
  app.log.warn({ err: error }, "could not preload Lua scripts; will load lazily");
});
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3001) });

const shutdown = (): void => {
  void app.close().then(() => {
    redisRaw.disconnect();
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
