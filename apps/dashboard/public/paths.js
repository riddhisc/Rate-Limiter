// Path rules shared by the screens: which paths are screens, where an old #/ link goes, and which
// "return to" value is safe. No page code here, so tests can load it on its own. The server keeps its
// own copy of the screen list (src/client-routes.ts); src/paths-parity.test.ts runs both on one table.

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID = new RegExp(`^${ID}$`, "i");
const TOKEN = /^[A-Za-z0-9_-]{1,200}$/;

const PUBLIC_PATHS = new Set([
  "/",
  "/sign-in",
  "/sign-up",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/demo",
]);
const APP_PATHS = new Set(["/dashboard", "/orgs", "/account/security"]);
const APP_PATTERNS = [
  new RegExp(`^/orgs/${ID}$`, "i"),
  new RegExp(`^/orgs/${ID}/(?:members|audit)$`, "i"),
  new RegExp(`^/orgs/${ID}/projects/${ID}$`, "i"),
  new RegExp(`^/orgs/${ID}/projects/${ID}/(?:rules|keys|lists|settings)$`, "i"),
];

/** "public", "app" (needs a session) or null (not a screen). */
export function routeKind(pathname) {
  if (PUBLIC_PATHS.has(pathname)) return "public";
  if (APP_PATHS.has(pathname) || APP_PATTERNS.some((p) => p.test(pathname))) return "app";
  return null;
}

/** The address of a project screen. `section` is "", "rules", "keys", "lists" or "settings". */
export function projectPath(orgId, projectId, section = "") {
  return `/orgs/${orgId}/projects/${projectId}${section === "" ? "" : `/${section}`}`;
}

/**
 * A "return to" value is safe only when it is a path on this site that is a signed-in screen. Anything
 * else (another site, //host, a backslash, a scheme such as javascript:, control characters) is
 * dropped, so the sign-in screen can never be used as an open redirect.
 */
export function safeReturnTo(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 300) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;
  let url;
  try {
    url = new URL(value, "https://app.invalid");
  } catch {
    return null;
  }
  if (url.origin !== "https://app.invalid") return null;
  return routeKind(url.pathname) === "app" ? url.pathname : null;
}

/** The sign-in address that comes back to `path` afterwards, or plain /sign-in when that is not safe. */
export function signInPath(path) {
  const back = safeReturnTo(path);
  return back === null ? "/sign-in" : `/sign-in?return_to=${encodeURIComponent(back)}`;
}

const OLD_SIMPLE = new Map([
  ["", "/"],
  ["welcome", "/"],
  ["try", "/demo"],
  ["login", "/sign-in"],
  ["signup", "/sign-up"],
  ["forgot", "/forgot-password"],
  ["security", "/account/security"],
]);

/**
 * Where an old hash link (#/try, #/login, #/verify?token=..., #/org/ID/p/ID ...) goes now, or null
 * when the hash is not one of the old shapes. Emails sent before the change still carry the old
 * links, so these keep working for at least one release. Only validated pieces (a fixed path, two
 * ids, a token of letters, digits, - and _) are put into the answer, never the raw hash.
 */
export function legacyHashToPath(hash) {
  if (typeof hash !== "string" || !hash.startsWith("#")) return null;
  const [rawPath = "", rawQuery = ""] = hash.slice(1).replace(/^\//, "").split("?");
  const parts = rawPath.split("/").filter(Boolean);
  const first = parts[0] ?? "";
  if (parts.length <= 1 && OLD_SIMPLE.has(first)) return OLD_SIMPLE.get(first) ?? null;
  if (parts.length === 1 && (first === "verify" || first === "reset")) {
    const target = first === "verify" ? "/verify-email" : "/reset-password";
    const token = new URLSearchParams(rawQuery).get("token") ?? "";
    return TOKEN.test(token) ? `${target}#token=${token}` : target;
  }
  if (first === "org" && UUID.test(parts[1] ?? "")) {
    if (parts.length === 2) return `/orgs/${parts[1]}`;
    if (parts.length === 4 && parts[2] === "p" && UUID.test(parts[3] ?? ""))
      return `/orgs/${parts[1]}/projects/${parts[3]}`;
  }
  return null;
}

/** Reads `token` from a URL fragment such as "#token=abc". */
export function tokenFromHash(hash) {
  if (typeof hash !== "string") return "";
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("token") ?? "";
  return TOKEN.test(token) ? token : "";
}
