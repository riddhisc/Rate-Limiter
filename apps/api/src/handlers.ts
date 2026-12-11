import { StoreUnavailableError } from "@riddhisc/gatekeeper-core";
import type { KeyAuthenticator } from "./auth.js";
import type { CheckService } from "./check-service.js";
import type { Metrics } from "./metrics.js";
import type { CheckRequest, ProjectConfig } from "./types.js";
import { HttpError } from "./types.js";

export interface HttpResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface ProjectDirectory {
  get(projectId: string): ProjectConfig | undefined | Promise<ProjectConfig | undefined>;
}

export interface HandlerDeps {
  /** Called once per project per process when a key first works (powers the onboarding wizard). */
  readonly tracker?: { note(projectId: string): void };
  readonly auth: KeyAuthenticator;
  readonly projects: ProjectDirectory;
  readonly service: CheckService;
  readonly metrics: Metrics;
}

export function problem(status: number, code: string, title: string, detail?: string): HttpResult {
  return {
    status,
    headers: { "content-type": "application/problem+json" },
    body: {
      type: `https://gatekeeper.dev/problems/${code}`,
      title,
      status,
      code,
      ...(detail === undefined ? {} : { detail }),
    },
  };
}

type Authed = { ok: true; project: ProjectConfig } | { ok: false; result: HttpResult };

async function authorise(deps: HandlerDeps, authorization: string | undefined): Promise<Authed> {
  const auth = await deps.auth.authenticate(authorization);
  if (!auth.ok) {
    deps.metrics.authFailures.inc({ reason: auth.reason });
    const code = auth.reason === "revoked" ? "api_key_revoked" : "invalid_api_key";
    return { ok: false, result: problem(401, code, "Invalid or missing API key") };
  }
  if (!auth.projection.scopes.includes("check")) {
    return { ok: false, result: problem(403, "insufficient_scope", "Key lacks the check scope") };
  }
  const project = await deps.projects.get(auth.projection.projectId);
  if (project === undefined)
    return {
      ok: false,
      result: problem(403, "project_not_configured", "Project has no configuration"),
    };
  return { ok: true, project };
}

function toProblem(deps: HandlerDeps, error: unknown): HttpResult {
  if (error instanceof HttpError) return problem(error.status, error.code, error.message);
  if (error instanceof StoreUnavailableError) {
    deps.metrics.storeErrors.inc();
    return problem(503, "store_unavailable", "Decision store unavailable");
  }
  throw error;
}

const seconds = (ms: number): string => String(Math.ceil(ms / 1000));

export async function handleCheck(
  deps: HandlerDeps,
  input: { authorization: string | undefined; body: CheckRequest },
): Promise<HttpResult> {
  const authed = await authorise(deps, input.authorization).catch((e: unknown) => ({
    ok: false as const,
    result: toProblem(deps, e),
  }));
  if (!authed.ok) return authed.result;
  try {
    deps.tracker?.note(authed.project.id);
    const r = await deps.service.check(authed.project, input.body);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (r.limit > 0) {
      headers["RateLimit-Limit"] = String(r.limit);
      headers["RateLimit-Remaining"] = String(r.remaining);
      headers["RateLimit-Reset"] = seconds(r.resetMs);
      if (r.policy !== undefined) headers["RateLimit-Policy"] = r.policy;
    }
    if (r.decision !== "allow")
      headers["Retry-After"] = String(Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
    return { status: 200, headers, body: r };
  } catch (error) {
    return toProblem(deps, error);
  }
}

export async function handleRelease(
  deps: HandlerDeps,
  input: { authorization: string | undefined; lease: string },
): Promise<HttpResult> {
  const authed = await authorise(deps, input.authorization).catch((e: unknown) => ({
    ok: false as const,
    result: toProblem(deps, e),
  }));
  if (!authed.ok) return authed.result;
  try {
    await deps.service.release(authed.project, input.lease);
    return { status: 204, headers: {}, body: null };
  } catch (error) {
    return toProblem(deps, error);
  }
}

export async function handleConnectionTest(
  deps: HandlerDeps,
  input: { authorization: string | undefined; redisOk: boolean },
): Promise<HttpResult> {
  const authed = await authorise(deps, input.authorization).catch((e: unknown) => ({
    ok: false as const,
    result: toProblem(deps, e),
  }));
  if (!authed.ok) return authed.result;
  deps.tracker?.note(authed.project.id);
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: {
      projectId: authed.project.id,
      configVersion: authed.project.version,
      failMode: authed.project.failMode,
      trustedProxyDepth: authed.project.trustedProxyDepth,
      redis: input.redisOk ? "ok" : "down",
      serverTime: new Date().toISOString(),
    },
  };
}
