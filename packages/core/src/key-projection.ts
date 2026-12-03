import { createHmac } from "node:crypto";
import type { RedisClient } from "./redis-client.js";

const KEY_PATTERN = /^gk_(live|test)_([a-z0-9]{8})_([A-Za-z0-9_-]{32,})$/;

export interface KeyProjection {
  readonly keyId: string;
  readonly projectId: string;
  readonly scopes: readonly string[];
  readonly status: "active" | "revoked";
}

export interface ParsedApiKey {
  readonly env: "live" | "test";
  readonly prefix: string;
}

export function parseApiKey(raw: string): ParsedApiKey | null {
  const m = KEY_PATTERN.exec(raw);
  if (m === null) return null;
  return { env: m[1] === "live" ? "live" : "test", prefix: m[2] ?? "" };
}

/** HMAC-SHA256 with a server-side pepper: fast enough for the hot path, useless without the pepper. */
export function hashApiKey(raw: string, pepper: string): string {
  return createHmac("sha256", pepper).update(raw).digest("hex");
}

export const projectionKey = (hash: string): string => `gk:keys:${hash}`;

export async function writeKeyProjection(
  redis: RedisClient,
  hash: string,
  projection: KeyProjection,
): Promise<void> {
  await redis.set(projectionKey(hash), JSON.stringify(projection));
}

/** Called by the control plane on revoke/rotate, in the same operation as the Postgres write. */
export async function revokeKeyProjection(redis: RedisClient, hash: string): Promise<void> {
  await redis.del(projectionKey(hash));
}

export async function readKeyProjection(
  redis: RedisClient,
  hash: string,
): Promise<KeyProjection | null> {
  const raw = await redis.get(projectionKey(hash));
  if (raw === null) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!isProjection(parsed)) return null;
  return parsed;
}

function isProjection(v: unknown): v is KeyProjection {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.keyId === "string" &&
    typeof o.projectId === "string" &&
    Array.isArray(o.scopes) &&
    (o.status === "active" || o.status === "revoked")
  );
}
