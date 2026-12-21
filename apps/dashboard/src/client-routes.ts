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
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%231f5eff'/%3E%3Cpath d='M16 6l8 3v6c0 5-3.4 8.6-8 10-4.6-1.4-8-5-8-10V9z' fill='none' stroke='white' stroke-width='2.2' stroke-linejoin='round'/%3E%3C/svg%3E" />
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
