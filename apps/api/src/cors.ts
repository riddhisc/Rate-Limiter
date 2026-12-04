import type { FastifyInstance } from "fastify";

const DEFAULT_ORIGINS = ["https://riddhisc.github.io"];

function allowedOrigins(): ReadonlySet<string> {
  const raw = process.env.CORS_ORIGINS;
  const list =
    raw === undefined || raw.trim() === ""
      ? DEFAULT_ORIGINS
      : raw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "");
  return new Set(list);
}

/**
 * Lets the public website call the API from a browser. Only origins on the allow list get CORS
 * headers (default: the GitHub Pages site); every other origin is untouched, so the API stays
 * a server-to-server API for everyone else.
 */
export function registerCors(app: FastifyInstance): void {
  const allowed = allowedOrigins();
  app.addHook("onRequest", (request, reply, done) => {
    const origin = request.headers.origin;
    if (origin === undefined || !allowed.has(origin)) {
      done();
      return;
    }
    void reply.header("access-control-allow-origin", origin);
    void reply.header("vary", "Origin");
    void reply.header(
      "access-control-expose-headers",
      "retry-after, ratelimit-limit, ratelimit-remaining, ratelimit-reset",
    );
    if (request.method === "OPTIONS") {
      void reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
      void reply.header("access-control-allow-headers", "authorization, content-type");
      void reply.header("access-control-max-age", "600");
      void reply.code(204).send();
      return;
    }
    done();
  });
}
