// Opening screens, page titles, and choosing which screen a path shows.
import { legacyHashToPath, routeKind, safeReturnTo, signInPath, tokenFromHash } from "/paths.js";
import { ApiError, api } from "./api.js";
import { authPage, forgotPage, resetPage, verifyPage } from "./auth.js";
import { errorNotice, h, link } from "./dom.js";
import { demoIsOn, tryPage, welcomePage } from "./guest.js";
import { currentProject, loadProjects, mount, where } from "./layout.js";
import { orgPage, orgsPage } from "./orgs.js";
import { orgSectionPage, projectPage } from "./overview.js";
import { securityPage } from "./security.js";
import { state, ui } from "./state.js";

/** Opens a screen without reloading the page: History API paths, not #/ routes. */
export function go(path, { replace = false } = {}) {
  ui.moveFocus = true;
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  void router();
}

/** Page titles in the "Name · Gatekeeper" style, one per screen. */
const TITLES = {
  "/": "Gatekeeper",
  "/sign-in": "Sign in",
  "/sign-up": "Create account",
  "/forgot-password": "Reset your password",
  "/reset-password": "Choose a new password",
  "/verify-email": "Confirm your email",
  "/demo": "Demo workspace",
  "/dashboard": "Overview",
  "/orgs": "Organizations",
  "/account/security": "Account security",
};

/** The name of the screen at an address, for the page title. */
function titleFor(path) {
  const fixed = TITLES[path];
  if (fixed !== undefined) return fixed;
  const at = where(path);
  if (at.project !== "")
    return (
      {
        "": "Overview",
        rules: "Rules",
        keys: "Keys",
        lists: "Lists",
        settings: "Project settings",
      }[at.section] ?? "Dashboard"
    );
  if (at.org !== "")
    return { "": "Projects", members: "Members", audit: "Audit log" }[at.section] ?? "Dashboard";
  return "Dashboard";
}

function setTitle(path) {
  document.title = path === "/" ? "Gatekeeper" : `${titleFor(path)} · Gatekeeper`;
}

/** Old #/ links (in emails already sent, in bookmarks) become the new paths. The token moves to the fragment of the new path. */
function upgradeOldLink() {
  if (!location.hash.startsWith("#")) return;
  const to = legacyHashToPath(location.hash);
  if (to !== null) history.replaceState(null, "", to);
  else if (location.hash.startsWith("#/"))
    history.replaceState(null, "", location.pathname + location.search);
}

/** Reads the one-time token from the fragment and removes it from the address bar and history entry. */
function takeFragmentToken() {
  const token = tokenFromHash(location.hash);
  if (location.hash !== "") history.replaceState(null, "", location.pathname + location.search);
  return token;
}

async function sessionOrNull() {
  if (state.user) return state.user;
  try {
    const me = await api("GET", "/api/me", undefined, {}, { quiet: true });
    state.user = me.user;
    state.orgs = me.orgs;
    state.mfaEnabled = me.mfaEnabled === true;
    return state.user;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

/** Where to go after signing in: the safe "return to" value from the address, else the dashboard. */
export function afterSignIn() {
  const back = safeReturnTo(new URLSearchParams(location.search).get("return_to"));
  go(back ?? "/dashboard", { replace: true });
}

function notFoundPage() {
  mount(
    h(
      "section",
      { class: "card auth" },
      h("h1", {}, "This page does not exist"),
      h("p", { class: "muted" }, "The address may be mistyped, or the page may have moved."),
      h("p", {}, link("/", "Go to the Gatekeeper dashboard")),
    ),
  );
}

export async function router() {
  upgradeOldLink();
  const path = location.pathname;
  const kind = routeKind(path);
  setTitle(path);
  try {
    if (kind === null) return notFoundPage();
    if (kind === "public") {
      if (path === "/reset-password") return resetPage(takeFragmentToken());
      if (path === "/verify-email") return await verifyPage(takeFragmentToken());
      const user = await sessionOrNull();
      // A real account that is already signed in has nothing to do on these screens.
      if (user !== null && !user.guest && ["/", "/sign-in", "/sign-up", "/demo"].includes(path))
        return go("/dashboard", { replace: true });
      if (path === "/demo") return await tryPage();
      if (path === "/") {
        if (user !== null) return go("/dashboard", { replace: true });
        return welcomePage(await demoIsOn());
      }
      if (path === "/sign-in" || path === "/sign-up")
        return authPage(path === "/sign-up" ? "signup" : "login", await demoIsOn());
      if (path === "/forgot-password") return forgotPage();
    }
    // Everything below needs a session. A visitor without one is sent to sign in and comes back here.
    if ((await sessionOrNull()) === null) return go(signInPath(path), { replace: true });
    await loadProjects();
    const parts = path.split("/").filter(Boolean);
    if (path === "/account/security") {
      if (state.user.guest) return go("/dashboard", { replace: true });
      return await securityPage();
    }
    if (parts[0] === "orgs" && parts[1] && parts[2] === "projects" && parts[3])
      return await projectPage(parts[1], parts[3], parts[4] ?? "");
    if (parts[0] === "orgs" && parts[1] && (parts[2] === "members" || parts[2] === "audit"))
      return await orgSectionPage(parts[1], parts[2]);
    if (parts[0] === "orgs" && parts[1]) return await orgPage(parts[1]);
    if (path === "/dashboard") {
      const pick = currentProject();
      if (pick !== undefined) return await projectPage(pick.orgId, pick.id);
    }
    return await orgsPage();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    mount(errorNotice(error), link("/dashboard", "Back to start"));
  }
}
