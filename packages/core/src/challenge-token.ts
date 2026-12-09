import { createHmac, timingSafeEqual } from "node:crypto";

export interface ChallengeClaims {
  /** Subject hash tag the token was issued to. */
  readonly sub: string;
  readonly pid: string;
  /** Rule the challenge was solved for. The token raises the limit of this rule only. */
  readonly rid: string;
  /** Random id, so each issued token is distinct and can be traced in logs. */
  readonly jti: string;
  /** Expiry, unix seconds. */
  readonly exp: number;
  /** Limit multiplier granted while the token is valid. */
  readonly mult: number;
}

const b64 = (b: Buffer): string => b.toString("base64url");

function sign(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(`v1.${payload}`).digest();
}

export function signChallengeToken(secret: string, claims: ChallengeClaims): string {
  const payload = b64(Buffer.from(JSON.stringify(claims)));
  return `v1.${payload}.${b64(sign(secret, payload))}`;
}

/** Returns the claims only if signature, expiry, project, subject and rule all match. */
export function verifyChallengeToken(
  secret: string,
  token: string,
  expected: { projectId: string; subject: string; ruleId: string; nowMs: number },
): ChallengeClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const [, payload, signature] = parts as [string, string, string];
  const given = Buffer.from(signature, "base64url");
  const want = sign(secret, payload);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isClaims(claims)) return null;
  if (claims.exp * 1000 <= expected.nowMs) return null;
  if (
    claims.pid !== expected.projectId ||
    claims.sub !== expected.subject ||
    claims.rid !== expected.ruleId
  )
    return null;
  return claims;
}

function isClaims(v: unknown): v is ChallengeClaims {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.sub === "string" &&
    typeof o.pid === "string" &&
    typeof o.rid === "string" &&
    typeof o.jti === "string" &&
    typeof o.exp === "number" &&
    typeof o.mult === "number" &&
    o.mult >= 1
  );
}
