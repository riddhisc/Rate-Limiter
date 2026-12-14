import type { FastifyInstance } from "fastify";
import { registerCors } from "./cors.js";

const SITE_URL = process.env.SITE_URL ?? "https://riddhisc.github.io/Rate-Limiter/";

const checkRequest = {
  type: "object",
  required: ["subject", "route", "method"],
  additionalProperties: false,
  properties: {
    subject: {
      type: "object",
      required: ["type", "value"],
      properties: {
        type: { type: "string", enum: ["ip", "api_key", "user", "composite"] },
        value: { type: "string", maxLength: 256, example: "1.2.3.4" },
      },
    },
    route: { type: "string", example: "/api/login" },
    method: { type: "string", example: "POST" },
    plan: { type: "string", description: "Optional plan name for per-plan limits." },
    cost: { type: "integer", minimum: 1, description: "Units this request consumes. Default 1." },
    challengeToken: { type: "string", description: "Token from a solved challenge." },
  },
} as const;

const checkResponse = {
  type: "object",
  properties: {
    decision: { type: "string", enum: ["allow", "deny", "challenge"] },
    reason: { type: "string", example: "ok" },
    ruleId: { type: "string", example: "login" },
    ruleVersion: { type: "integer" },
    limit: { type: "integer", example: 5 },
    remaining: { type: "integer", example: 4 },
    resetMs: { type: "integer", description: "Milliseconds until the window resets." },
    retryAfterMs: { type: "integer", description: "When denied, how long to wait." },
    policy: { type: "string", example: "5;w=60" },
  },
} as const;

const problemResponse = (description: string): object => ({
  description,
  content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } },
});

export const openApiDocument = {
  openapi: "3.0.3",
  info: {
    title: "Gatekeeper API",
    version: "1.0.0",
    description:
      "Rate limiting, quotas and abuse prevention as a service. [Back to the Gatekeeper site](" +
      SITE_URL +
      ")\n\n" +
      "**Try it:** click **Authorize**, paste your API key, then open `POST /v1/check` and press **Try it out**. " +
      "The demo rule allows 5 requests per minute on `/api/login`, so run it six times and watch the decision change.",
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: {
      bearer: { type: "http", scheme: "bearer", description: "API key, e.g. gk_test_demo0001_..." },
    },
    schemas: {
      CheckRequest: checkRequest,
      CheckResponse: checkResponse,
      RecentDecisions: {
        type: "object",
        properties: {
          project: { type: "string", example: "demo" },
          order: { type: "string", example: "newest_first" },
          clientsMasked: { type: "boolean", example: true },
          scanned: { type: "integer" },
          count: { type: "integer" },
          decisions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ts: { type: "integer", description: "Epoch milliseconds." },
                time: { type: "string", format: "date-time" },
                client: { type: "string", example: "203.0.113.0/24" },
                route: { type: "string", example: "/api/login" },
                method: { type: "string", example: "POST" },
                decision: { type: "string", enum: ["allow", "deny", "challenge"] },
                reason: { type: "string", example: "rate_limited" },
                ruleId: { type: "string", example: "login" },
              },
            },
          },
        },
      },
      Problem: {
        type: "object",
        properties: {
          type: { type: "string" },
          title: { type: "string" },
          status: { type: "integer" },
          code: { type: "string", example: "invalid_api_key" },
        },
      },
    },
  },
  paths: {
    "/v1/check": {
      post: {
        summary: "Check a request against the rules",
        description: "The hot path. Call it before doing the work; act on `decision`.",
        security: [{ bearer: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CheckRequest" },
              example: {
                subject: { type: "ip", value: "1.2.3.4" },
                route: "/api/login",
                method: "POST",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Decision made.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/CheckResponse" } },
            },
          },
          "400": problemResponse("Invalid request body."),
          "401": problemResponse("Missing or invalid API key."),
          "403": problemResponse("Key has no access, or the project has no configuration."),
        },
      },
    },
    "/v1/check/release": {
      post: {
        summary: "Release a concurrency lease",
        security: [{ bearer: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["lease"],
                properties: { lease: { type: "string" } },
              },
            },
          },
        },
        responses: {
          "200": { description: "Lease released." },
          "401": problemResponse("Missing or invalid API key."),
        },
      },
    },
    "/v1/challenge/verify": {
      post: {
        summary: "Verify a solved human check and get a challenge token",
        description:
          "Only served when the server has a TURNSTILE_SECRET. Send the Turnstile response your visitor produced; on success you get a short-lived token to pass as challengeToken on later checks for the same subject and route.",
        security: [{ bearer: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["subject", "route", "method", "turnstileToken"],
                properties: {
                  subject: { type: "object" },
                  route: { type: "string" },
                  method: { type: "string" },
                  turnstileToken: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Token, its expiry and the limit multiplier it grants." },
          "401": problemResponse("Missing or invalid API key."),
          "422": problemResponse("The challenge was not solved, or the route has no challenge."),
          "503": problemResponse("The challenge provider is unavailable."),
        },
      },
    },
    "/v1/connection-test": {
      post: {
        summary: "Verify that your integration reaches Gatekeeper",
        security: [{ bearer: [] }],
        responses: {
          "200": { description: "Connection details." },
          "401": problemResponse("Missing or invalid API key."),
        },
      },
    },
    "/v1/decisions/recent": {
      get: {
        summary: "Recent public-demo decisions (read-only, clients masked)",
        description:
          "Feeds the website's Replay page. Needs a key with the `decisions:read` scope, and serves only the public demo project. " +
          "Client identifiers are masked: IPv4 is truncated to /24, IPv6 to /48, everything else is a keyed hash. " +
          "Reads at most 500 events, cached for 2 seconds, rate limited per client. Never writes.",
        security: [{ bearer: [] }],
        parameters: [
          {
            name: "limit",
            in: "query",
            required: false,
            schema: { type: "integer", minimum: 1, maximum: 500, default: 200 },
          },
        ],
        responses: {
          "200": {
            description:
              "Newest first. `scanned` is how many stream entries were examined; `count` is how many belonged to the demo project.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/RecentDecisions" } },
            },
          },
          "400": problemResponse("limit is not an integer from 1 to 500."),
          "401": problemResponse("Missing or invalid API key."),
          "403": problemResponse(
            "Key lacks decisions:read, or belongs to a project that is not public.",
          ),
          "429": problemResponse("Rate limited. See Retry-After."),
          "503": problemResponse("Recent decisions are temporarily unavailable."),
        },
      },
    },
    "/healthz": {
      get: { summary: "Liveness", responses: { "200": { description: "Server is up." } } },
    },
    "/readyz": {
      get: {
        summary: "Readiness (Redis and config)",
        description:
          "The status code says whether the service is ready. The body only names which dependency is down when the request carries the METRICS_TOKEN bearer token. In production without METRICS_TOKEN the detail is never shown.",
        responses: { "200": { description: "Ready." }, "503": { description: "Not ready." } },
      },
    },
    "/metrics": {
      get: {
        summary: "Prometheus metrics",
        description:
          "Needs the METRICS_TOKEN bearer token. Without a token it is open in development and refused (401) in production.",
        responses: {
          "200": { description: "Metrics text." },
          "401": { description: "A bearer token is required." },
        },
      },
    },
  },
} as const;

const SWAGGER_VERSION = "5.17.14";

const docsHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Gatekeeper API</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@${SWAGGER_VERSION}/swagger-ui.css" />
</head>
<body>
  <div style="padding:10px 20px;background:#f4f6f8;border-bottom:1px solid #e3e5e8;font:15px system-ui,sans-serif">
    <a href="${SITE_URL}" style="color:#1f5eff;text-decoration:none;font-weight:600">&larr; Back to the Gatekeeper site</a>
  </div>
  <div id="ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@${SWAGGER_VERSION}/swagger-ui-bundle.js"></script>
  <script>
    window.ui = SwaggerUIBundle({ url: "/openapi.json", dom_id: "#ui", deepLinking: true, persistAuthorization: true });
  </script>
</body>
</html>`;

/** Human-friendly entry points: an API explorer at /docs, and / sends visitors to the public website. */
export function registerDocs(app: FastifyInstance): void {
  registerCors(app);
  app.get("/openapi.json", () => openApiDocument);
  app.get("/docs", (_request, reply) => reply.type("text/html; charset=utf-8").send(docsHtml));
  app.get("/", (_request, reply) => reply.code(302).header("location", SITE_URL).send());
}
