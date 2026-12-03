import type { Decision } from "./types.js";

const seconds = (ms: number): string => String(Math.max(0, Math.ceil(ms / 1000)));

/** IETF RateLimit header fields plus Retry-After for non-allowed decisions. */
export function rateLimitHeaders(decision: Decision): Record<string, string> {
  const h: Record<string, string> = { "x-gatekeeper-source": decision.source };
  if (decision.limit > 0) {
    h["ratelimit-limit"] = String(decision.limit);
    h["ratelimit-remaining"] = String(decision.remaining);
    h["ratelimit-reset"] = seconds(decision.resetMs);
    if (decision.policy !== undefined) h["ratelimit-policy"] = decision.policy;
  }
  if (!decision.allowed)
    h["retry-after"] = String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000)));
  if (decision.decision === "challenge") h["x-gatekeeper-challenge"] = "required";
  return h;
}

export function denialStatus(decision: Decision): number {
  if (decision.source === "fail-closed") return 503;
  if (decision.reason === "denylisted") return 403;
  return 429;
}

export function denialBody(decision: Decision): {
  error: string;
  reason: string;
  retryAfterSeconds: number;
  challenge?: boolean;
} {
  return {
    error:
      decision.source === "fail-closed"
        ? "service_unavailable"
        : decision.decision === "challenge"
          ? "challenge_required"
          : decision.reason === "denylisted"
            ? "forbidden"
            : "rate_limited",
    reason: decision.reason,
    retryAfterSeconds: Math.max(1, Math.ceil(decision.retryAfterMs / 1000)),
    ...(decision.decision === "challenge" ? { challenge: true } : {}),
  };
}

export function denialResponse(decision: Decision): Response {
  return new Response(JSON.stringify(denialBody(decision)), {
    status: denialStatus(decision),
    headers: { "content-type": "application/json", ...rateLimitHeaders(decision) },
  });
}
