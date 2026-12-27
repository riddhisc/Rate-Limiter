import type { Gatekeeper } from "../client.js";
import { denialResponse, rateLimitHeaders } from "../headers.js";
import type { CheckParams, Decision, SubjectInput } from "../types.js";
import { clientIp, ipSubject } from "./context.js";

export interface GuardOptions {
  subject?: (req: Request, ip: string) => SubjectInput | Promise<SubjectInput>;
  /** Route template sent to Gatekeeper. Defaults to the URL pathname. */
  route?: string | ((req: Request) => string);
  plan?: (req: Request) => string | undefined | Promise<string | undefined>;
  cost?: number;
  /** Platforms that expose the TCP peer (e.g. a Node server) can supply it here. */
  remoteAddress?: (req: Request) => string | undefined;
}

export interface GuardResult {
  readonly decision: Decision;
  /** Present when the request must be stopped: return it as-is. */
  readonly response: Response | null;
  /** RateLimit-* headers to add to the response you send when allowed. */
  readonly headers: Headers;
}

/**
 * Framework-neutral primitive for Next.js middleware, route handlers, Hono, Workers... anything using Request/Response.
 * When `decision.allowed` and `decision.lease` is set, the caller must release it via `gk.release(decision.lease)`.
 */
export async function guard(
  gk: Gatekeeper,
  req: Request,
  options: GuardOptions = {},
): Promise<GuardResult> {
  const ip = clientIp(gk, req.headers, options.remoteAddress?.(req));
  const subject = options.subject ? await options.subject(req, ip) : ipSubject(ip);
  const plan = await options.plan?.(req);
  const route =
    typeof options.route === "function"
      ? options.route(req)
      : (options.route ?? new URL(req.url).pathname);
  const params: CheckParams = {
    subject,
    route,
    method: req.method.toUpperCase(),
    ...(plan === undefined ? {} : { plan }),
    ...(options.cost === undefined ? {} : { cost: options.cost }),
  };
  const decision = await gk.check(params);
  return {
    decision,
    response: decision.allowed ? null : denialResponse(decision),
    headers: new Headers(rateLimitHeaders(decision)),
  };
}

function releaseOnStreamEnd(
  body: ReadableStream<Uint8Array>,
  release: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          await release();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        await release();
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        await release();
      }
    },
  });
}

/** Wraps a Next.js App Router route handler (or any `(Request, ctx) => Response`). */
export function withGatekeeper<C>(
  gk: Gatekeeper,
  handler: (req: Request, ctx: C) => Response | Promise<Response>,
  options: GuardOptions = {},
): (req: Request, ctx: C) => Promise<Response> {
  return async (req, ctx) => {
    const g = await guard(gk, req, options);
    if (g.response !== null) return g.response;
    const lease = g.decision.lease;
    let released = false;
    const release = async () => {
      if (released || lease === undefined) return;
      released = true;
      await gk.release(lease);
    };
    let res: Response;
    try {
      res = await handler(req, ctx);
    } catch (err) {
      await release();
      throw err;
    }
    // Rebuild rather than mutate: Response headers can be immutable (e.g. fetch() results).
    const headers = new Headers(res.headers);
    g.headers.forEach((value, key) => headers.set(key, value));
    if (res.body === null || lease === undefined) {
      await release();
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
    return new Response(releaseOnStreamEnd(res.body, release), {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };
}
