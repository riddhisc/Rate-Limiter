import type { Gatekeeper } from "../client.js";
import { denialBody, denialStatus, rateLimitHeaders } from "../headers.js";
import type { CheckParams, Decision, SubjectInput } from "../types.js";
import { clientIp, ipSubject } from "./context.js";

/** Structural types so the SDK needs neither express nor @types/express. */
export interface ExpressLikeRequest {
  method?: string | undefined;
  url?: string | undefined;
  originalUrl?: string | undefined;
  baseUrl?: string | undefined;
  path?: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | undefined };
}
export interface ExpressLikeResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
  once?(event: string, listener: () => void): unknown;
  on?(event: string, listener: () => void): unknown;
}
export type NextFunction = (error?: unknown) => void;

export interface ExpressOptions {
  subject?: (req: ExpressLikeRequest, ip: string) => SubjectInput | Promise<SubjectInput>;
  route?: (req: ExpressLikeRequest) => string;
  plan?: (req: ExpressLikeRequest) => string | undefined;
  cost?: number;
  /** Receives every decision, e.g. for logging. */
  onDecision?: (decision: Decision, req: ExpressLikeRequest) => void;
}

const defaultRoute = (req: ExpressLikeRequest): string => {
  if (req.baseUrl !== undefined && req.path !== undefined) return `${req.baseUrl}${req.path}`;
  return (req.originalUrl ?? req.url ?? "/").split("?")[0] ?? "/";
};

export function expressMiddleware(gk: Gatekeeper, options: ExpressOptions = {}) {
  return (req: ExpressLikeRequest, res: ExpressLikeResponse, next: NextFunction): void => {
    void (async () => {
      const ip = clientIp(gk, req.headers, req.socket?.remoteAddress);
      const subject = options.subject ? await options.subject(req, ip) : ipSubject(ip);
      const plan = options.plan?.(req);
      const params: CheckParams = {
        subject,
        route: (options.route ?? defaultRoute)(req),
        method: (req.method ?? "GET").toUpperCase(),
        ...(plan === undefined ? {} : { plan }),
        ...(options.cost === undefined ? {} : { cost: options.cost }),
      };
      const decision = await gk.check(params);
      options.onDecision?.(decision, req);
      for (const [k, v] of Object.entries(rateLimitHeaders(decision))) res.setHeader(k, v);
      if (decision.allowed) {
        const lease = decision.lease;
        if (lease !== undefined && (res.once !== undefined || res.on !== undefined)) {
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            void gk.release(lease);
          };
          const subscribe = (ev: string) =>
            res.once !== undefined ? res.once(ev, release) : res.on?.(ev, release);
          subscribe("finish");
          subscribe("close");
        }
        next();
        return;
      }
      res.statusCode = denialStatus(decision);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(denialBody(decision)));
    })().catch(next);
  };
}
