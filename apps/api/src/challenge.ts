import { randomUUID } from "node:crypto";
import { signChallengeToken, subjectTag } from "@riddhisc/gatekeeper-core";
import type { KeyAuthenticator } from "./auth.js";
import { problem, type HttpResult, type ProjectDirectory } from "./handlers.js";
import { selectRule } from "./route-match.js";
import type { Metrics } from "./metrics.js";
import type { Subject } from "./types.js";

export interface ChallengeVerification {
  readonly success: boolean;
  readonly errorCodes: readonly string[];
}

/** The seam that keeps Cloudflare out of tests and lets self-hosters plug in hCaptcha, reCAPTCHA, etc. */
export interface ChallengeVerifier {
  verify(token: string, remoteIp?: string): Promise<ChallengeVerification>;
}

export class ChallengeUnavailableError extends Error {}

export class TurnstileVerifier implements ChallengeVerifier {
  constructor(
    private readonly options: {
      secret: string;
      fetch?: typeof fetch;
      endpoint?: string;
      timeoutMs?: number;
    },
  ) {}

  async verify(token: string, remoteIp?: string): Promise<ChallengeVerification> {
    const form = new URLSearchParams({ secret: this.options.secret, response: token });
    if (remoteIp !== undefined) form.set("remoteip", remoteIp);
    const f = this.options.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(
        this.options.endpoint ?? "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        {
          method: "POST",
          body: form,
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 3000),
        },
      );
    } catch (error) {
      throw new ChallengeUnavailableError(error instanceof Error ? error.message : String(error));
    }
    if (!res.ok) throw new ChallengeUnavailableError(`siteverify responded ${String(res.status)}`);
    const body = (await res.json()) as { success?: unknown; "error-codes"?: unknown };
    return {
      success: body.success === true,
      errorCodes: Array.isArray(body["error-codes"])
        ? body["error-codes"].filter((c): c is string => typeof c === "string")
        : [],
    };
  }
}

/** Deterministic verifier for tests and local demos. */
export class MockChallengeVerifier implements ChallengeVerifier {
  constructor(private readonly accepted: (token: string) => boolean = (t) => t === "ok-token") {}
  verify(token: string): Promise<ChallengeVerification> {
    return Promise.resolve(
      this.accepted(token)
        ? { success: true, errorCodes: [] }
        : { success: false, errorCodes: ["invalid-input-response"] },
    );
  }
}

export interface ChallengeDeps {
  readonly auth: KeyAuthenticator;
  readonly projects: ProjectDirectory;
  readonly verifier: ChallengeVerifier;
  readonly challengeSecret: string;
  readonly metrics: Metrics;
  readonly clock?: () => number;
  /** How long a solved challenge keeps the raised limit. Default 5 minutes. */
  readonly tokenTtlSeconds?: number;
}

export interface VerifyChallengeRequest {
  readonly subject: Subject;
  readonly route: string;
  readonly method: string;
  readonly turnstileToken: string;
}

/**
 * POST /v1/challenge/verify. After the user solves the challenge in their browser, the customer's
 * server sends the Turnstile token here; on success we return a short-lived signed token that the
 * SDK passes on later checks to get the rule's raised limit.
 */
export async function handleVerifyChallenge(
  deps: ChallengeDeps,
  input: { authorization: string | undefined; body: VerifyChallengeRequest; remoteIp?: string },
): Promise<HttpResult> {
  const auth = await deps.auth.authenticate(input.authorization);
  if (!auth.ok) return problem(401, "invalid_api_key", "Invalid or missing API key");
  if (!auth.projection.scopes.includes("check"))
    return problem(403, "insufficient_scope", "Key lacks the check scope");
  const project = await deps.projects.get(auth.projection.projectId);
  if (project === undefined)
    return problem(403, "project_not_configured", "Project has no configuration");

  const rule = selectRule(project.rules, input.body.route, input.body.method);
  if (rule?.challenge === undefined)
    return problem(422, "challenge_not_configured", "No challenge is configured for this route");

  let verdict: ChallengeVerification;
  try {
    verdict = await deps.verifier.verify(input.body.turnstileToken, input.remoteIp);
  } catch {
    return problem(503, "challenge_unavailable", "Challenge provider unavailable");
  }
  if (!verdict.success) {
    deps.metrics.checks.inc({ decision: "challenge_failed", reason: "invalid_token" });
    return problem(
      422,
      "challenge_failed",
      "Challenge was not solved",
      verdict.errorCodes.join(","),
    );
  }

  const subject = input.body.subject;
  const value =
    subject.type === "composite"
      ? Object.keys(subject.parts ?? {})
          .sort()
          .map((k) => `${k}=${subject.parts?.[k] ?? ""}`)
          .join("|")
      : subject.value;
  const nowMs = (deps.clock ?? Date.now)();
  const exp = Math.floor(nowMs / 1000) + (deps.tokenTtlSeconds ?? 300);
  const token = signChallengeToken(deps.challengeSecret, {
    sub: subjectTag(project.id, subject.type, value),
    pid: project.id,
    rid: rule.id,
    jti: randomUUID(),
    exp,
    mult: rule.challenge.multiplier,
  });
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: {
      token,
      expiresAt: new Date(exp * 1000).toISOString(),
      multiplier: rule.challenge.multiplier,
    },
  };
}
