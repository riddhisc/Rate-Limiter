/**
 * The paths the browser app owns. The server answers each of them with the one HTML page and lets
 * public/app.js draw the screen (History API routing). Everything else that is not an API route,
 * a static file or /healthz gets the real 404. The browser keeps its own copy of this list in
 * public/paths.js; client-routes.test.ts feeds both the same table so they cannot drift apart.
 */

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** Screens a signed-out visitor may open. "/" is the welcome page. */
const PUBLIC_PATHS: ReadonlySet<string> = new Set([
  "/",
  "/sign-in",
  "/sign-up",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/demo",
]);

/** Screens that need a session. A signed-out visitor is sent to /sign-in first. */
const APP_PATHS: ReadonlySet<string> = new Set(["/dashboard", "/orgs", "/account/security"]);

const APP_PATTERNS: readonly RegExp[] = [
  new RegExp(`^/orgs/${ID}$`, "i"),
  new RegExp(`^/orgs/${ID}/(?:members|audit)$`, "i"),
  new RegExp(`^/orgs/${ID}/projects/${ID}$`, "i"),
  new RegExp(`^/orgs/${ID}/projects/${ID}/(?:rules|keys|lists|settings)$`, "i"),
];

export type ClientRouteKind = "public" | "app";

/** "public", "app" or null when the path is not a screen. The path is matched exactly. */
export function clientRouteKind(pathname: string): ClientRouteKind | null {
  if (PUBLIC_PATHS.has(pathname)) return "public";
  if (APP_PATHS.has(pathname) || APP_PATTERNS.some((p) => p.test(pathname))) return "app";
  return null;
}

/** A small styled page for an unknown path. It uses only the app's own stylesheet and scripts. */
export const NOT_FOUND_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Page not found · Gatekeeper</title>
    <meta name="robots" content="noindex" />
    <meta name="theme-color" content="#0b1020" />
    <script src="/theme-init.js"></script>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <main class="not-found">
      <section class="card auth">
        <p class="eyebrow">Error 404</p>
        <h1>This page does not exist</h1>
        <p class="muted">The address may be mistyped, or the page may have moved.</p>
        <p><a class="btn-link" href="/">Go to the Gatekeeper dashboard</a></p>
      </section>
    </main>
  </body>
</html>
`;
