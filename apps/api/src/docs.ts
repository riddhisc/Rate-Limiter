import type { FastifyInstance } from "fastify";
import { registerCors } from "./cors.js";
import { openApiDocument, SITE_URL } from "./openapi.js";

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
