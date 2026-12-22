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
import { state, ui, type Org, type User } from "./state.js";

/** Opens a screen without reloading the page: History API paths, not #/ routes. */
export function go(path: string, { replace = false }: { replace?: boolean } = {}): void {
  ui.moveFocus = true;
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  void router();
}

/** Page titles in the "Name · Gatekeeper" style, one per screen. */
const TITLES: Partial<Record<string, string>> = {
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

const PROJECT_TITLES: Partial<Record<string, string>> = {
  "": "Overview",
  rules: "Rules",
  keys: "Keys",
  lists: "Lists",
  settings: "Project settings",
};
const ORG_TITLES: Partial<Record<string, string>> = {
  "": "Projects",
  members: "Members",
  audit: "Audit log",
};

/** The name of the screen at an address, for the page title. */
function titleFor(path: string): string {
  const fixed = TITLES[path];
  if (fixed !== undefined) return fixed;
  const at = where(path);
  if (at.project !== "") return PROJECT_TITLES[at.section] ?? "Dashboard";
  if (at.org !== "") return ORG_TITLES[at.section] ?? "Dashboard";
  return "Dashboard";
}

function setTitle(path: string): void {
  document.title = path === "/" ? "Gatekeeper" : `${titleFor(path)} · Gatekeeper`;
}

/** Old #/ links (in emails already sent, in bookmarks) become the new paths. The token moves to the fragment of the new path. */
function upgradeOldLink(): void {
  if (!location.hash.startsWith("#")) return;
  const to = legacyHashToPath(location.hash);
  if (to !== null) history.replaceState(null, "", to);
  else if (location.hash.startsWith("#/"))
    history.replaceState(null, "", location.pathname + location.search);
}

/** Reads the one-time token from the fragment and removes it from the address bar and history entry. */
function takeFragmentToken(): string {
  const token = tokenFromHash(location.hash);
  if (location.hash !== "") history.replaceState(null, "", location.pathname + location.search);
  return token;
}

/** The body of GET /api/me. */
interface Me {
  user: User;
  orgs: Org[];
  mfaEnabled?: boolean;
}

async function sessionOrNull(): Promise<User | null> {
  if (state.user) return state.user;
  try {
    const me = (await api("GET", "/api/me", undefined, {}, { quiet: true })) as Me;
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
export function afterSignIn(): void {
  const back = safeReturnTo(new URLSearchParams(location.search).get("return_to"));
  go(back ?? "/dashboard", { replace: true });
}

function notFoundPage(): void {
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

export async function router(): Promise<void> {
  upgradeOldLink();
  const path = location.pathname;
  const kind = routeKind(path);
  setTitle(path);
  try {
    if (kind === null) {
      notFoundPage();
      return;
    }
    if (kind === "public") {
      if (path === "/reset-password") {
        resetPage(takeFragmentToken());
        return;
      }
      if (path === "/verify-email") {
        await verifyPage(takeFragmentToken());
        return;
      }
      const user = await sessionOrNull();
      // A real account that is already signed in has nothing to do on these screens.
      if (user !== null && !user.guest && ["/", "/sign-in", "/sign-up", "/demo"].includes(path)) {
        go("/dashboard", { replace: true });
        return;
      }
      if (path === "/demo") {
        await tryPage();
        return;
      }
      if (path === "/") {
        if (user !== null) go("/dashboard", { replace: true });
        else welcomePage(await demoIsOn());
        return;
      }
      if (path === "/sign-in" || path === "/sign-up") {
        authPage(path === "/sign-up" ? "signup" : "login", await demoIsOn());
        return;
      }
      if (path === "/forgot-password") {
        forgotPage();
        return;
      }
    }
    // Everything below needs a session. A visitor without one is sent to sign in and comes back here.
    const user = await sessionOrNull();
    if (user === null) {
      go(signInPath(path), { replace: true });
      return;
    }
    await loadProjects();
    const parts = path.split("/").filter(Boolean);
    if (path === "/account/security") {
      if (user.guest) {
        go("/dashboard", { replace: true });
        return;
      }
      await securityPage();
      return;
    }
    if (parts[0] === "orgs" && parts[1] && parts[2] === "projects" && parts[3]) {
      await projectPage(parts[1], parts[3], parts[4] ?? "");
      return;
    }
    if (parts[0] === "orgs" && parts[1] && (parts[2] === "members" || parts[2] === "audit")) {
      await orgSectionPage(parts[1], parts[2]);
      return;
    }
    if (parts[0] === "orgs" && parts[1]) {
      await orgPage(parts[1]);
      return;
    }
    if (path === "/dashboard") {
      const pick = currentProject();
      if (pick !== undefined) {
        await projectPage(pick.orgId, pick.id);
        return;
      }
    }
    await orgsPage();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    mount(errorNotice(error), link("/dashboard", "Back to start"));
  }
}
