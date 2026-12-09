import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Operational endpoints (`/metrics` and the detail in `/readyz`) describe the service's internals,
 * so with an ops token configured they need `Authorization: Bearer <token>`. Without a token they
 * stay open, which keeps local development and the public demo working unchanged.
 */
export function opsAccess(
  token: string | undefined,
  authorization: string | undefined,
): "open" | "granted" | "denied" {
  if (token === undefined || token === "") return "open";
  const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  const given = match?.[1];
  if (given === undefined) return "denied";
  // Compare digests so the comparison takes the same time whatever the lengths are.
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b) ? "granted" : "denied";
}
