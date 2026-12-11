import { randomBytes } from "node:crypto";
import { Redis } from "ioredis";
import { hashApiKey, writeKeyProjection } from "@riddhisc/gatekeeper-core";
import { IoRedisClient } from "./ioredis-client.js";

/** Dev-only: mints an API key for a project from the rules file and writes its Redis projection. */
const projectId = process.argv[2] ?? "demo";
const pepper = process.env.KEY_PEPPER;
if (pepper === undefined || pepper === "") throw new Error("KEY_PEPPER is required");

const prefix = randomBytes(6).toString("hex").slice(0, 8);
const key = `gk_test_${prefix}_${randomBytes(30).toString("base64url")}`;
const redisRaw = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
await writeKeyProjection(new IoRedisClient(redisRaw), hashApiKey(key, pepper), {
  keyId: `seed-${prefix}`,
  projectId,
  scopes: ["check"],
  status: "active",
});
redisRaw.disconnect();
console.log(`Project: ${projectId}\nAPI key (shown once): ${key}`);
