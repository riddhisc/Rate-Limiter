export const ORG_ID = "11111111-2222-4333-8444-555555555555";
export const PROJECT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ORG = ORG_ID;
const PROJECT = PROJECT_ID;

/** One table of paths and what each is, fed to both the server (client-routes.ts) and the browser (public/paths.js). */
export const ROUTE_TABLE: readonly (readonly [string, "public" | "app" | null])[] = [
  ["/", "public"],
  ["/sign-in", "public"],
  ["/sign-up", "public"],
  ["/forgot-password", "public"],
  ["/reset-password", "public"],
  ["/verify-email", "public"],
  ["/demo", "public"],
  ["/dashboard", "app"],
  ["/orgs", "app"],
  ["/account/security", "app"],
  [`/orgs/${ORG}`, "app"],
  [`/orgs/${ORG}/members`, "app"],
  [`/orgs/${ORG}/audit`, "app"],
  [`/orgs/${ORG}/projects/${PROJECT}`, "app"],
  [`/orgs/${ORG}/projects/${PROJECT}/rules`, "app"],
  [`/orgs/${ORG}/projects/${PROJECT}/keys`, "app"],
  [`/orgs/${ORG}/projects/${PROJECT}/lists`, "app"],
  [`/orgs/${ORG}/projects/${PROJECT}/settings`, "app"],
  // not screens
  ["/api", null],
  ["/api/me", null],
  ["/api/orgs", null],
  ["/healthz", null],
  ["/app.js", null],
  ["/app/router.js", null],
  ["/index.html", null],
  ["/sign-in/", null],
  ["/Sign-In", null],
  ["/sign-in/extra", null],
  ["/orgs/", null],
  ["/orgs/not-a-uuid", null],
  [`/orgs/${ORG}/nothing`, null],
  [`/orgs/${ORG}/projects`, null],
  [`/orgs/${ORG}/projects/${PROJECT}/other`, null],
  [`/orgs/${ORG}/projects/${PROJECT}/rules/extra`, null],
  ["/account", null],
  ["//evil.com", null],
  ["/../etc/passwd", null],
  ["", null],
];
