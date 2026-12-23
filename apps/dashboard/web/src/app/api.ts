// Calls to the dashboard's own /api routes.
import { routeKind, signInPath } from "/paths.js";
import { SITE_URL } from "./config.js";
import { go } from "./router.js";
import { state, type Me } from "./state.js";

/** What a visitor reads when the server refuses a write because of where it came from. No configuration is shown. */
const NOT_VERIFIED_MESSAGE = `This request could not be verified. Reload the page, or start from ${SITE_URL.replace(/\/$/, "")}.`;

export interface Issue {
  path: string;
  message: string;
}

/** The shape of a refused request's body. */
interface ErrorBody {
  error?: {
    code?: string;
    message?: string;
    issues?: Issue[];
    currentVersion?: number;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: Issue[];
  readonly currentVersion: number | undefined;

  constructor(status: number, body: ErrorBody | null) {
    super(
      body?.error?.code === "request_not_verified"
        ? NOT_VERIFIED_MESSAGE
        : (body?.error?.message ?? `Request failed (${String(status)})`),
    );
    this.status = status;
    this.code = body?.error?.code ?? "error";
    this.issues = body?.error?.issues ?? [];
    this.currentVersion = body?.error?.currentVersion;
  }
}

export async function api(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  { quiet = false }: { quiet?: boolean } = {},
): Promise<unknown> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const data: unknown = text === "" ? null : JSON.parse(text);
  if (!res.ok) {
    if (
      res.status === 401 &&
      !quiet &&
      !path.startsWith("/api/auth/") &&
      !path.startsWith("/api/demo/")
    ) {
      const wasGuest = state.user?.guest !== undefined;
      state.user = null;
      state.guestEnded = wasGuest;
      if (routeKind(location.pathname) === "app")
        go(wasGuest ? "/demo" : signInPath(location.pathname), { replace: true });
    }
    throw new ApiError(res.status, data as ErrorBody | null);
  }
  return data;
}

export async function loadMe(): Promise<void> {
  const me = (await api("GET", "/api/me")) as Me;
  state.user = me.user;
  state.orgs = me.orgs;
  state.mfaEnabled = me.mfaEnabled === true;
}
