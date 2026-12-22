import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import {
  ConflictError,
  ForbiddenError,
  GUEST_LIMITS,
  GuestBlockedError,
  GuestLimitError,
  IdempotencyConflictError,
  NotFoundError,
  PreconditionFailedError,
  PreconditionRequiredError,
  RateLimitedError,
  ValidationFailedError,
  type Actor,
  type ControlPlane,
  type Lists,
  type Role,
} from "@gatekeeper/control-plane";
import { limiterIp, type TrafficPattern } from "@riddhisc/gatekeeper-core";
import { AttemptLimiter } from "./attempts.js";
import { SAMPLE_RULES, seedGuestWorkspace } from "./guest.js";
import { GateFullError, SerialGate } from "./serial-gate.js";
import {
  InvalidCredentialsError,
  MfaFailedError,
  MfaUnavailableError,
  StepUpFailedError,
  type AuthService,
  type SecondFactor,
  type UserView,
} from "./auth.js";
import { clientRouteKind, NOT_FOUND_PAGE } from "./client-routes.js";
import { hostnameOf, isAllowedOrigin } from "./origins.js";
import { RefusalLog } from "./refusal-log.js";

export interface AppOptions {
  readonly cp: ControlPlane;
  readonly auth: AuthService;
  /** Exact origin of the dashboard site, such as https://dashboard.example.com. */
  readonly origin?: string;
  /**
   * Several exact origins (see origins.ts), used instead of `origin` when given. A write is
   * accepted only when its Origin header equals one of them.
   */
  readonly origins?: readonly string[];
  /**
   * Old host names (see LEGACY_HOSTS in origins.ts). A GET or HEAD for a page on one of them is
   * answered with 308 to the same path on the first dashboard origin. /api and /healthz never are.
   */
  readonly legacyHosts?: readonly string[];
  /** Where operational lines go (refused origins). Default: nowhere, so tests stay quiet. */
  readonly logLine?: (line: string) => void;
  /** Set the Secure flag on the session cookie. Turn on whenever the site is served over https. */
  readonly secureCookies: boolean;
  /** How many proxies sit in front of this server. 0 trusts only the socket address. */
  readonly trustedProxyDepth?: number;
  /** Refuse creating organizations until the account's email is confirmed. Default true. */
  readonly requireVerifiedEmail?: boolean;
  /** Runs sending work after the response is written, so its timing cannot reveal anything. */
  readonly settle?: (work: Promise<void>) => void;
  readonly clock?: () => number;
  readonly log?: (message: string, error: unknown) => void;
  /** How long a login waits once an account has had many failures from anywhere. Default 2000. */
  readonly guessDelayMs?: number;
  /** Failures per hour, from all addresses together, after which logins to an account wait. Default 50. */
  readonly guessLimitPerAccount?: number;
  /** Logins that may wait behind the running one for an over-cap account. Default 5. */
  readonly guessQueueMax?: number;
  /** Accounts tracked at once by the guess queue. Default 10000. */
  readonly guessQueueMaxAccounts?: number;
  /** Waits for a number of milliseconds. Replaceable so tests need not wait. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Guest organizations (ADR-022). Without this the guest routes answer 404 and nobody can start one. */
  readonly demo?: {
    /** Guest organizations that may exist at once. Beyond this: "the demo is full". Default 40. */
    readonly maxGuests?: number;
    /** Guest sessions one address (an IPv6 /64 counts as one) may start per hour. Default 3. */
    readonly startsPerHour?: number;
  };
}

interface Ctx {
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly body: unknown;
  readonly user: UserView;
  /** The address as the socket or proxy reported it. Used for the audit log. */
  readonly ip: string;
  /** The same address as a limiter key: an IPv6 client is grouped by its /64, mapped IPv4 is IPv4. */
  readonly ipKey: string;
  readonly token: string;
  readonly req: IncomingMessage;
}

interface Result {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

type Handler = (ctx: Ctx) => Promise<Result>;
interface Route {
  readonly method: string;
  readonly path: string;
  readonly segments: readonly string[];
  readonly handler: Handler;
  readonly open: boolean;
}

/** The session cookie over plain http (local development). */
export const COOKIE = "gk_session";
/** With https the cookie gets the __Host- prefix: browsers then insist on Secure, Path=/ and no Domain. */
export const SECURE_COOKIE = "__Host-gk_session";

const PAGE_HEADERS = {
  "cache-control": "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

/** A static file, read once at start-up, with a tag of its content so a browser can ask "has it changed?" and get a 304. */
interface StaticPage {
  type: string;
  body: Buffer;
  etag: string;
}

/** The screens (apps/dashboard/public and the compiled dist/web), read once at start-up. Only these exact paths are served. */
function loadPages(): ReadonlyMap<string, StaticPage> {
  const pages = new Map<string, StaticPage>();
  const files: [string, string, string][] = [
    ["/", "public/index.html", "text/html; charset=utf-8"],
    ["/app.js", "public/app.js", "text/javascript; charset=utf-8"],
    ["/style.css", "public/style.css", "text/css; charset=utf-8"],
    ["/theme-init.js", "public/theme-init.js", "text/javascript; charset=utf-8"],
    ["/paths.js", "public/paths.js", "text/javascript; charset=utf-8"],
  ];
  // The screens' modules, served at /app/<name>.js. Those still written in JavaScript are in
  // public/app/; those moved to TypeScript are compiled from web/src into dist/web/app/. Both lists
  // come from the directories at start-up, never from the request, so no other path is reachable.
  for (const from of ["public/app", "dist/web/app"]) {
    try {
      for (const file of readdirSync(new URL(`../${from}/`, import.meta.url))) {
        if (/^[a-z][a-z-]*\.js$/.test(file)) {
          files.push([`/app/${file}`, `${from}/${file}`, "text/javascript; charset=utf-8"]);
        }
      }
    } catch {
      // no such directory: nothing extra to serve
    }
  }
  for (const [path, file, type] of files) {
    try {
      const body = readFileSync(new URL(`../${file}`, import.meta.url));
      const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 20)}"`;
      pages.set(path, { type, body, etag });
    } catch {
      // running without the screens (for example in a stripped-down test setup): the API still works
    }
  }
  return pages;
}
const MAX_BODY = 256 * 1024;
/** Routes that need no session (sign-up, login, reset, confirm) never take more than this. */
const OPEN_BODY_MAX = 8 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLES: readonly string[] = ["owner", "admin", "viewer"];
const PATTERNS: readonly string[] = ["steady", "burst", "attack"];

/**
 * Routes a guest session may not call (ADR-022): second-factor settings, anything that sends an
 * email, adding people, and making more organizations. Checked in one place before any handler runs.
 * Rotating keys, live keys and member changes are refused again inside the control plane.
 */
export const GUEST_BLOCKED_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/mfa/setup",
  "POST /api/mfa/enable",
  "POST /api/mfa/disable",
  "POST /api/mfa/recovery-codes",
  "POST /api/auth/resend-verification",
  "POST /api/orgs",
  "PUT /api/orgs/:org/members/:user",
  "DELETE /api/orgs/:org/members/:user",
]);

class HttpProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Readonly<Record<string, unknown>> = {},
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(message);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function obj(body: unknown): Record<string, unknown> {
  if (!isObj(body)) throw new HttpProblem(400, "invalid_request", "expected a JSON object body");
  return body;
}
const optStr = (o: Record<string, unknown>, k: string): string | undefined => {
  const v = o[k];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new HttpProblem(400, "invalid_request", `${k} must be a string`);
  return v;
};
function reqStr(o: Record<string, unknown>, k: string): string {
  const v = optStr(o, k);
  if (v === undefined) throw new HttpProblem(400, "invalid_request", `${k} is required`);
  return v;
}
const optInt = (o: Record<string, unknown>, k: string): number | undefined => {
  const v = o[k];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v))
    throw new HttpProblem(400, "invalid_request", `${k} must be a number`);
  return v;
};
/** A required string no longer than `max`: a shape check that says nothing about secrets. */
function bounded(o: Record<string, unknown>, k: string, max: number): string {
  const v = reqStr(o, k);
  if (v.length > max) throw new HttpProblem(400, "invalid_request", `${k} is too long`);
  return v;
}

/** Exactly one of `code` and `recoveryCode`. */
function secondFactor(o: Record<string, unknown>, allowRecovery = true): SecondFactor {
  const code = optStr(o, "code");
  const recoveryCode = allowRecovery ? optStr(o, "recoveryCode") : undefined;
  if ((code === undefined) === (recoveryCode === undefined))
    throw new HttpProblem(
      400,
      "invalid_request",
      allowRecovery ? "send either code or recoveryCode" : "code is required",
    );
  if (code !== undefined) {
    if (code.length > 64) throw new HttpProblem(400, "invalid_request", "code is too long");
    return { code };
  }
  if ((recoveryCode ?? "").length > 64)
    throw new HttpProblem(400, "invalid_request", "recoveryCode is too long");
  return { recoveryCode: recoveryCode ?? "" };
}

function failMode(o: Record<string, unknown>): "open" | "closed" | undefined {
  const v = optStr(o, "failMode");
  if (v === undefined) return undefined;
  if (v !== "open" && v !== "closed")
    throw new HttpProblem(400, "invalid_request", 'failMode must be "open" or "closed"');
  return v;
}

/** Client address as the nth entry from the right of X-Forwarded-For, when proxies are trusted. */
export function clientIp(req: IncomingMessage, depth: number): string {
  const remote = req.socket.remoteAddress ?? "unknown";
  if (depth <= 0) return remote;
  const header = req.headers["x-forwarded-for"];
  const raw = Array.isArray(header) ? header.join(",") : (header ?? "");
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const candidate = parts[parts.length - depth];
  return candidate !== undefined && isIP(candidate) !== 0 ? candidate : remote;
}

function readCookie(req: IncomingMessage, name: string): string {
  const header = req.headers.cookie;
  if (header === undefined) return "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new HttpProblem(413, "payload_too_large", "request body too large");
    chunks.push(buf);
  }
  if (size === 0) return undefined;
  const type = req.headers["content-type"] ?? "";
  if (!type.toLowerCase().startsWith("application/json"))
    throw new HttpProblem(415, "unsupported_media_type", "send the body as application/json");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpProblem(400, "invalid_json", "the body is not valid JSON");
  }
}

const json = (status: number, body: unknown, headers?: Record<string, string>): Result => ({
  status,
  body,
  ...(headers === undefined ? {} : { headers }),
});

/** The dashboard's JSON API: sign-in, then the control plane over HTTP. */
export function createApp(options: AppOptions): Server {
  const { cp, auth } = options;
  const clock = options.clock ?? Date.now;
  const depth = options.trustedProxyDepth ?? 0;
  const log =
    options.log ??
    ((message: string, error: unknown): void => {
      console.error(message, error);
    });
  const cookieName = options.secureCookies ? SECURE_COOKIE : COOKIE;
  const sleep =
    options.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }));
  const guessDelayMs = options.guessDelayMs ?? 2000;
  // Per address (an IPv6 /64 counts as one): any sign-up or login attempt.
  // Per account AND address: failed logins. Keyed by both so a stranger's failures never lock the
  // real owner out. Per account from anywhere: a high cap that only adds a delay (see login).
  const byAddress = new AttemptLimiter(30, 10 * 60_000, clock);
  const byAccount = new AttemptLimiter(10, 10 * 60_000, clock);
  const byEmailEverywhere = new AttemptLimiter(
    options.guessLimitPerAccount ?? 50,
    3_600_000,
    clock,
  );
  // An account over that cap lets one password check run at a time, each after the delay, so the
  // most anyone can guess is 3600 / (delay in seconds) times an hour, from any number of addresses.
  const guessGate = new SerialGate(options.guessQueueMax ?? 5, options.guessQueueMaxAccounts);
  // The second sign-in step: failed codes per account AND address, kept apart from the password
  // counter so a correct password (which resets that one) can never wipe the code failures.
  const byAccountCode = new AttemptLimiter(10, 10 * 60_000, clock);
  // Password or code failures on the two-step settings, per signed-in account.
  const byStepUp = new AttemptLimiter(10, 10 * 60_000, clock);
  // Emails: at most 10 requests per address and 3 emails per mailbox in an hour, and 20 token
  // submissions per address in 10 minutes. Counted whether or not the account exists.
  const mailByAddress = new AttemptLimiter(10, 3_600_000, clock);
  const mailByEmail = new AttemptLimiter(3, 3_600_000, clock);
  const tokenByAddress = new AttemptLimiter(20, 10 * 60_000, clock);
  const requireVerified = options.requireVerifiedEmail ?? true;
  // Guest sessions: starts per address, and one start at a time so the cap cannot be overshot.
  const demo = options.demo;
  const maxGuests = demo?.maxGuests ?? 40;
  const guestStarts = new AttemptLimiter(demo?.startsPerHour ?? 3, 3_600_000, clock);
  let startQueue: Promise<unknown> = Promise.resolve();
  const settle =
    options.settle ??
    ((work: Promise<void>): void => {
      work.catch((error: unknown) => {
        log("sending an email failed", error);
      });
    });

  const pages = loadPages();
  const refusals = new RefusalLog(options.logLine ?? (() => undefined), clock);
  const legacyHosts = new Set(options.legacyHosts ?? []);
  const canonicalOrigin = options.origins?.[0] ?? options.origin;
  const routes: Route[] = [];
  const route = (method: string, path: string, handler: Handler, open = false): void => {
    routes.push({
      method,
      path,
      segments: path.split("/").filter((s) => s !== ""),
      handler,
      open,
    });
  };

  const actor = (ctx: Ctx): Actor => {
    const orgId = ctx.params.org ?? "";
    if (!UUID.test(orgId)) throw new NotFoundError("organization not found");
    return { userId: ctx.user.id, orgId, ip: ctx.ip };
  };

  const cookie = (token: string, expiresAt: number | null): string => {
    const attrs = [`${cookieName}=${token}`, "Path=/", "HttpOnly", "SameSite=Lax"];
    attrs.push(
      expiresAt === null
        ? "Max-Age=0"
        : `Max-Age=${String(Math.max(0, Math.floor((expiresAt - clock()) / 1000)))}`,
    );
    if (options.secureCookies) attrs.push("Secure");
    return attrs.join("; ");
  };

  const throttle = (ip: string, limiter: AttemptLimiter = byAddress): void => {
    const wait = limiter.retryAfterSeconds(ip);
    if (wait > 0)
      throw new HttpProblem(
        429,
        "rate_limited",
        "too many attempts, try again later",
        {},
        {
          "retry-after": String(wait),
        },
      );
  };

  // Many failures against one account from many addresses: do not lock it (that would let a
  // stranger lock the owner out). Make guessing slow instead: one check at a time, each after the
  // delay, with a short queue. The owner still gets in, only later. Passwords and codes share this.
  const guarded = async (email: string, attempt: () => Promise<Result>): Promise<Result> => {
    if (byEmailEverywhere.retryAfterSeconds(email) === 0) return attempt();
    try {
      return await guessGate.run(email, async () => {
        await sleep(guessDelayMs);
        return attempt();
      });
    } catch (error) {
      if (!(error instanceof GateFullError)) throw error;
      const retryAfter = Math.max(1, Math.ceil(((error.waiting + 1) * guessDelayMs) / 1000));
      throw new HttpProblem(
        429,
        "rate_limited",
        "too many sign-in attempts for this account, try again shortly",
        {},
        { "retry-after": String(retryAfter) },
      );
    }
  };

  // ---- sign-in -----------------------------------------------------------------------------
  route(
    "POST",
    "/api/auth/signup",
    async (ctx) => {
      throttle(ctx.ipKey);
      byAddress.record(ctx.ipKey);
      const b = obj(ctx.body);
      const result = await auth.register(reqStr(b, "email"), reqStr(b, "password"));
      // The answer is the same whether the address was new or taken, and no session is opened, so
      // it cannot be used to find out who has an account. The mailbox cap also stops sign-up being
      // used to flood someone's inbox; over the cap the answer is still the same.
      if (mailByEmail.retryAfterSeconds(result.email) === 0) {
        mailByEmail.record(result.email);
        settle(
          result.created
            ? auth.requestEmailVerification(result.userId)
            : auth.notifyAlreadyRegistered(result.email),
        );
      }
      return json(202, { ok: true, message: "Check your email to finish creating your account." });
    },
    true,
  );

  route(
    "POST",
    "/api/auth/login",
    async (ctx) => {
      throttle(ctx.ipKey);
      const b = obj(ctx.body);
      const email = reqStr(b, "email").trim().toLowerCase().slice(0, 254);
      const accountKey = `${email}\u0000${ctx.ipKey}`;
      const wait = byAccount.retryAfterSeconds(accountKey);
      if (wait > 0)
        throw new HttpProblem(
          429,
          "rate_limited",
          "too many failed attempts, try again later",
          {},
          {
            "retry-after": String(wait),
          },
        );
      byAddress.record(ctx.ipKey);
      return guarded(email, async () => {
        try {
          const outcome = await auth.beginLogin(email, reqStr(b, "password"), ctx.ipKey);
          if (outcome.mfaRequired) {
            // No session yet, and the password counter is left alone: the second step has its own.
            return json(200, { mfaRequired: true, challenge: outcome.challenge });
          }
          byAccount.reset(accountKey);
          return json(
            200,
            { user: outcome.session.user },
            { "set-cookie": cookie(outcome.session.token, outcome.session.expiresAt) },
          );
        } catch (error) {
          if (error instanceof InvalidCredentialsError) {
            byAccount.record(accountKey);
            byEmailEverywhere.record(email);
          }
          throw error;
        }
      });
    },
    true,
  );

  route(
    "POST",
    "/api/auth/login/mfa",
    async (ctx) => {
      throttle(ctx.ipKey);
      const b = obj(ctx.body);
      const challenge = bounded(b, "challenge", 256);
      const factor = secondFactor(b);
      byAddress.record(ctx.ipKey);
      // An unknown, expired or foreign challenge looks exactly like a wrong code.
      const email = auth.challengeAccount(challenge, ctx.ipKey);
      if (email === null) throw new MfaFailedError();
      const accountKey = `${email}\u0000${ctx.ipKey}`;
      const wait = byAccountCode.retryAfterSeconds(accountKey);
      if (wait > 0)
        throw new HttpProblem(
          429,
          "rate_limited",
          "too many failed attempts, try again later",
          {},
          { "retry-after": String(wait) },
        );
      return guarded(email, async () => {
        try {
          const session = await auth.completeLogin(challenge, ctx.ipKey, factor);
          byAccountCode.reset(accountKey);
          return json(
            200,
            { user: session.user },
            { "set-cookie": cookie(session.token, session.expiresAt) },
          );
        } catch (error) {
          if (error instanceof MfaFailedError) {
            byAccountCode.record(accountKey);
            byEmailEverywhere.record(email);
          }
          throw error;
        }
      });
    },
    true,
  );

  // ---- email confirmation and password reset -----------------------------------------------
  // The answers here never depend on whether an address has an account.
  route(
    "POST",
    "/api/auth/forgot",
    (ctx) => {
      throttle(ctx.ipKey, mailByAddress);
      mailByAddress.record(ctx.ipKey);
      const email = reqStr(obj(ctx.body), "email").trim().toLowerCase();
      if (email.length <= 254 && mailByEmail.retryAfterSeconds(email) === 0) {
        mailByEmail.record(email);
        settle(auth.requestPasswordReset(email));
      }
      return Promise.resolve(json(202, { ok: true }));
    },
    true,
  );

  route(
    "POST",
    "/api/auth/reset",
    async (ctx) => {
      throttle(ctx.ipKey, tokenByAddress);
      tokenByAddress.record(ctx.ipKey);
      const b = obj(ctx.body);
      if (!(await auth.resetPassword(reqStr(b, "token"), reqStr(b, "password"))))
        throw new HttpProblem(400, "invalid_token", "this link is invalid or has expired");
      return json(200, { ok: true }, { "set-cookie": cookie("", null) });
    },
    true,
  );

  // A POST, not a GET, so a mail scanner that opens the link cannot use it up.
  route(
    "POST",
    "/api/auth/verify",
    async (ctx) => {
      throttle(ctx.ipKey, tokenByAddress);
      tokenByAddress.record(ctx.ipKey);
      if (!(await auth.verifyEmail(reqStr(obj(ctx.body), "token"))))
        throw new HttpProblem(400, "invalid_token", "this link is invalid or has expired");
      return json(200, { ok: true });
    },
    true,
  );

  route("POST", "/api/auth/resend-verification", (ctx) => {
    throttle(ctx.ipKey, mailByAddress);
    mailByAddress.record(ctx.ipKey);
    if (!ctx.user.emailVerified && mailByEmail.retryAfterSeconds(ctx.user.email) === 0) {
      mailByEmail.record(ctx.user.email);
      settle(auth.requestEmailVerification(ctx.user.id));
    }
    return Promise.resolve(json(202, { ok: true }));
  });

  // ---- guest sessions (ADR-022) ------------------------------------------------------------
  route(
    "GET",
    "/api/demo",
    () =>
      Promise.resolve(
        json(200, {
          enabled: demo !== undefined,
          limits: {
            projects: GUEST_LIMITS.projects,
            rules: GUEST_LIMITS.rules,
            keys: GUEST_LIMITS.keys,
            listEntries: GUEST_LIMITS.listEntries,
            minutes: GUEST_LIMITS.sessionMs / 60_000,
            maxWindowMinutes: GUEST_LIMITS.maxWindowMs / 60_000,
            startsPerHour: demo?.startsPerHour ?? 3,
            sampleRules: SAMPLE_RULES.length,
          },
        }),
      ),
    true,
  );

  route(
    "POST",
    "/api/demo/start",
    (ctx) => {
      if (demo === undefined) throw new HttpProblem(404, "not_found", "not found");
      throttle(ctx.ipKey, guestStarts);
      const run = async (): Promise<Result> => {
        throttle(ctx.ipKey, guestStarts); // checked again once it is this request's turn
        if ((await cp.systemCountGuestOrgs()) >= maxGuests)
          throw new HttpProblem(
            503,
            "demo_full",
            "The demo is full right now. Try again in a few minutes.",
            {},
            { "retry-after": "300" },
          );
        guestStarts.record(ctx.ipKey);
        const session = await auth.startGuest(GUEST_LIMITS.sessionMs);
        const { org, project } = await seedGuestWorkspace(cp, session.user.id, ctx.ip);
        return json(
          201,
          { user: session.user, org, project, expiresAt: session.expiresAt },
          { "set-cookie": cookie(session.token, session.expiresAt), "cache-control": "no-store" },
        );
      };
      const turn = startQueue.then(run, run);
      startQueue = turn.catch(() => undefined);
      return turn;
    },
    true,
  );

  route("POST", "/api/auth/logout", async (ctx) => {
    await auth.logout(ctx.token);
    return json(200, { ok: true }, { "set-cookie": cookie("", null) });
  });

  route("GET", "/api/me", async (ctx) =>
    json(200, {
      user: ctx.user,
      orgs: await cp.listOrgs(ctx.user.id),
      mfaEnabled: await auth.mfaEnabled(ctx.user.id),
    }),
  );

  // ---- two-step sign-in settings -----------------------------------------------------------
  // Each change asks for the password again, and a code where it matters, so a stolen session
  // cookie alone cannot switch the second factor off. Wrong answers share one limiter per account.
  const stepUp = async <T>(userId: string, work: () => Promise<T>): Promise<T> => {
    throttle(userId, byStepUp);
    try {
      const result = await work();
      byStepUp.reset(userId);
      return result;
    } catch (error) {
      if (error instanceof StepUpFailedError) byStepUp.record(userId);
      throw error;
    }
  };

  route("POST", "/api/mfa/setup", async (ctx) => json(200, await auth.mfaSetup(ctx.user)));

  route("POST", "/api/mfa/enable", async (ctx) => {
    const b = obj(ctx.body);
    const password = bounded(b, "password", 1024);
    const code = bounded(b, "code", 64);
    const recoveryCodes = await stepUp(ctx.user.id, () =>
      auth.mfaEnable(ctx.user, password, code, ctx.token),
    );
    return json(200, { recoveryCodes });
  });

  route("POST", "/api/mfa/disable", async (ctx) => {
    const b = obj(ctx.body);
    const password = bounded(b, "password", 1024);
    const factor = secondFactor(b);
    await stepUp(ctx.user.id, () => auth.mfaDisable(ctx.user, password, factor, ctx.token));
    return json(200, { ok: true });
  });

  route("POST", "/api/mfa/recovery-codes", async (ctx) => {
    const b = obj(ctx.body);
    const password = bounded(b, "password", 1024);
    const factor = secondFactor(b, false);
    const code = "code" in factor ? factor.code : "";
    const recoveryCodes = await stepUp(ctx.user.id, () =>
      auth.mfaRegenerateCodes(ctx.user, password, code),
    );
    return json(200, { recoveryCodes });
  });

  // ---- organizations and members -----------------------------------------------------------
  route("POST", "/api/orgs", async (ctx) => {
    // Normally unreachable (blocked for guests before this runs); kept as a second lock.
    if (ctx.user.guest !== undefined)
      throw new HttpProblem(403, "guest_not_allowed", "not available in a guest session");
    if (requireVerified && !ctx.user.emailVerified)
      throw new HttpProblem(403, "email_not_verified", "confirm your email address first");
    const b = obj(ctx.body);
    const org = await cp.createOrg(ctx.user.id, reqStr(b, "name"), reqStr(b, "slug"));
    return json(201, { org });
  });

  route("GET", "/api/orgs/:org/members", async (ctx) =>
    json(200, { members: await cp.listMembers(actor(ctx)) }),
  );
  route("PUT", "/api/orgs/:org/members/:user", async (ctx) => {
    const role = reqStr(obj(ctx.body), "role");
    if (!ROLES.includes(role))
      throw new HttpProblem(400, "invalid_request", "role must be owner, admin or viewer");
    await cp.setMember(actor(ctx), ctx.params.user ?? "", role as Role);
    return json(200, { ok: true });
  });
  route("DELETE", "/api/orgs/:org/members/:user", async (ctx) => {
    await cp.removeMember(actor(ctx), ctx.params.user ?? "");
    return json(200, { ok: true });
  });

  // ---- projects ----------------------------------------------------------------------------
  route("GET", "/api/orgs/:org/projects", async (ctx) =>
    json(200, { projects: await cp.listProjects(actor(ctx)) }),
  );
  route("POST", "/api/orgs/:org/projects", async (ctx) => {
    const b = obj(ctx.body);
    const mode = failMode(b);
    const depthValue = optInt(b, "trustedProxyDepth");
    const out = await cp.createProject(actor(ctx), {
      slug: reqStr(b, "slug"),
      name: reqStr(b, "name"),
      ...(mode === undefined ? {} : { failMode: mode }),
      ...(depthValue === undefined ? {} : { trustedProxyDepth: depthValue }),
    });
    return json(201, out);
  });
  route("GET", "/api/orgs/:org/projects/:project", async (ctx) =>
    json(200, { project: await cp.getProject(actor(ctx), ctx.params.project ?? "") }),
  );
  route("PATCH", "/api/orgs/:org/projects/:project", async (ctx) => {
    const b = obj(ctx.body);
    const name = optStr(b, "name");
    const mode = failMode(b);
    const depthValue = optInt(b, "trustedProxyDepth");
    const out = await cp.updateProject(actor(ctx), ctx.params.project ?? "", {
      ...(name === undefined ? {} : { name }),
      ...(mode === undefined ? {} : { failMode: mode }),
      ...(depthValue === undefined ? {} : { trustedProxyDepth: depthValue }),
    });
    return json(200, out);
  });
  route("DELETE", "/api/orgs/:org/projects/:project", async (ctx) =>
    json(200, await cp.deleteProject(actor(ctx), ctx.params.project ?? "")),
  );

  // ---- API keys ----------------------------------------------------------------------------
  route("GET", "/api/orgs/:org/projects/:project/keys", async (ctx) =>
    json(200, { keys: await cp.listApiKeys(actor(ctx), ctx.params.project ?? "") }),
  );
  route("POST", "/api/orgs/:org/projects/:project/keys", async (ctx) => {
    const b = obj(ctx.body);
    const scopes = b.scopes;
    if (!Array.isArray(scopes) || !scopes.every((s) => typeof s === "string"))
      throw new HttpProblem(400, "invalid_request", "scopes must be a list of strings");
    const env = optStr(b, "env");
    if (env !== undefined && env !== "live" && env !== "test")
      throw new HttpProblem(400, "invalid_request", 'env must be "live" or "test"');
    // The secret key appears in this response once and is never retrievable again.
    const out = await cp.createApiKey(actor(ctx), ctx.params.project ?? "", {
      label: optStr(b, "label") ?? "",
      scopes,
      ...(env === undefined ? {} : { env }),
    });
    return json(201, out, { "cache-control": "no-store" });
  });
  route("POST", "/api/orgs/:org/projects/:project/keys/:key/rotate", async (ctx) =>
    json(200, await cp.rotateApiKey(actor(ctx), ctx.params.project ?? "", ctx.params.key ?? ""), {
      "cache-control": "no-store",
    }),
  );
  route("POST", "/api/orgs/:org/projects/:project/keys/:key/revoke", async (ctx) =>
    json(200, await cp.revokeApiKey(actor(ctx), ctx.params.project ?? "", ctx.params.key ?? "")),
  );

  // ---- rules -------------------------------------------------------------------------------
  route("GET", "/api/orgs/:org/projects/:project/rules", async (ctx) =>
    json(200, { rules: await cp.listRules(actor(ctx), ctx.params.project ?? "") }),
  );
  route("POST", "/api/orgs/:org/projects/:project/rules", async (ctx) => {
    const idem = ctx.req.headers["idempotency-key"];
    const out = await cp.createRule(
      actor(ctx),
      ctx.params.project ?? "",
      ctx.body,
      typeof idem === "string" ? { idempotencyKey: idem } : {},
    );
    return json(201, out, { etag: `"${String(out.rule.version)}"` });
  });
  route("GET", "/api/orgs/:org/projects/:project/rules/:rule", async (ctx) => {
    const rule = await cp.getRule(actor(ctx), ctx.params.project ?? "", ctx.params.rule ?? "");
    return json(200, { rule }, { etag: `"${String(rule.version)}"` });
  });
  route("PUT", "/api/orgs/:org/projects/:project/rules/:rule", async (ctx) => {
    const match = ctx.req.headers["if-match"];
    const parsed = typeof match === "string" ? /^"?(\d+)"?$/.exec(match.trim()) : null;
    const idem = ctx.req.headers["idempotency-key"];
    const out = await cp.updateRule(
      actor(ctx),
      ctx.params.project ?? "",
      ctx.params.rule ?? "",
      ctx.body,
      {
        ...(parsed?.[1] === undefined ? {} : { ifMatch: Number(parsed[1]) }),
        ...(typeof idem === "string" ? { idempotencyKey: idem } : {}),
      },
    );
    return json(200, out, { etag: `"${String(out.rule.version)}"` });
  });
  route("GET", "/api/orgs/:org/projects/:project/rules/:rule/versions", async (ctx) =>
    json(200, {
      versions: await cp.listRuleVersions(
        actor(ctx),
        ctx.params.project ?? "",
        ctx.params.rule ?? "",
      ),
    }),
  );
  route("POST", "/api/orgs/:org/projects/:project/simulate", async (ctx) => {
    const b = obj(ctx.body);
    const pattern = optStr(b, "pattern");
    if (pattern !== undefined && !PATTERNS.includes(pattern))
      throw new HttpProblem(400, "invalid_request", "pattern must be steady, burst or attack");
    const subjects = optInt(b, "subjects");
    const rate = optInt(b, "ratePerSecond");
    const duration = optInt(b, "durationMs");
    return json(
      200,
      await cp.simulate(actor(ctx), ctx.params.project ?? "", b.rule, {
        ...(pattern === undefined ? {} : { pattern: pattern as TrafficPattern }),
        ...(subjects === undefined ? {} : { subjects }),
        ...(rate === undefined ? {} : { ratePerSecond: rate }),
        ...(duration === undefined ? {} : { durationMs: duration }),
      }),
    );
  });

  // ---- allow and deny lists, audit ---------------------------------------------------------
  route("GET", "/api/orgs/:org/projects/:project/lists", async (ctx) =>
    json(200, await cp.getLists(actor(ctx), ctx.params.project ?? "")),
  );
  route("PUT", "/api/orgs/:org/projects/:project/lists", async (ctx) => {
    const b = obj(ctx.body);
    const out = await cp.setLists(actor(ctx), ctx.params.project ?? "", {
      allowlist: (b.allowlist ?? []) as Lists["allowlist"],
      denylist: (b.denylist ?? []) as Lists["denylist"],
    });
    return json(200, out);
  });
  route("GET", "/api/orgs/:org/audit", async (ctx) => {
    const requested = Number(ctx.query.get("limit") ?? "50");
    const limit = Number.isFinite(requested)
      ? Math.min(200, Math.max(1, Math.floor(requested)))
      : 50;
    return json(200, { entries: await cp.listAudit(actor(ctx), limit) });
  });

  route("GET", "/healthz", () => Promise.resolve(json(200, { status: "ok" })), true);

  // ---- request handling --------------------------------------------------------------------
  const toProblem = (error: unknown): HttpProblem => {
    if (error instanceof HttpProblem) return error;
    if (error instanceof ValidationFailedError)
      return new HttpProblem(400, "validation_failed", "the request is not valid", {
        issues: error.issues,
      });
    if (error instanceof InvalidCredentialsError)
      return new HttpProblem(401, "invalid_credentials", error.message);
    if (error instanceof MfaFailedError) return new HttpProblem(401, "invalid_code", error.message);
    if (error instanceof StepUpFailedError)
      return new HttpProblem(403, "verification_failed", error.message);
    if (error instanceof MfaUnavailableError)
      return new HttpProblem(503, "mfa_unavailable", error.message);
    if (error instanceof GuestBlockedError)
      return new HttpProblem(403, "guest_not_allowed", error.message);
    if (error instanceof GuestLimitError) return new HttpProblem(403, "guest_limit", error.message);
    if (error instanceof ForbiddenError)
      return new HttpProblem(403, "forbidden", "you do not have access to do that");
    if (error instanceof NotFoundError) return new HttpProblem(404, "not_found", "not found");
    if (error instanceof ConflictError) return new HttpProblem(409, "conflict", error.message);
    if (error instanceof PreconditionFailedError)
      return new HttpProblem(412, "version_mismatch", "someone changed this since you loaded it", {
        currentVersion: error.currentVersion,
      });
    if (error instanceof IdempotencyConflictError)
      return new HttpProblem(
        422,
        "idempotency_conflict",
        "that Idempotency-Key was used with a different request",
      );
    if (error instanceof PreconditionRequiredError)
      return new HttpProblem(
        428,
        "precondition_required",
        "send If-Match with the version you are editing",
      );
    if (error instanceof RateLimitedError)
      return new HttpProblem(
        429,
        "rate_limited",
        "too many requests",
        {},
        {
          "retry-after": String(error.retryAfterSeconds),
        },
      );
    log("unhandled error", error);
    return new HttpProblem(500, "internal_error", "something went wrong");
  };

  const sameOrigin = (req: IncomingMessage, hasSession: boolean): boolean => {
    const site = req.headers["sec-fetch-site"];
    if (site === "cross-site") return false;
    const origin = req.headers.origin;
    if (origin === undefined) {
      // Browsers send Origin or Sec-Fetch-Site on every write. A request that carries a session
      // cookie but neither is not from a browser page, so it gets no benefit of the doubt.
      // Without a cookie there is nothing to abuse, so scripts and tools stay allowed.
      return !(hasSession && site === undefined);
    }
    const allowed = options.origins ?? (options.origin === undefined ? [] : [options.origin]);
    if (allowed.length > 0) return isAllowedOrigin(allowed, origin);
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  };

  const send = (res: ServerResponse, result: Result): void => {
    const body = result.body === undefined ? "" : JSON.stringify(result.body);
    res.writeHead(result.status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...result.headers,
    });
    res.end(body);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const readOnly = req.method === "GET" || req.method === "HEAD";
      const isApi = url.pathname === "/api" || url.pathname.startsWith("/api/");
      // An old host name sends its pages to the canonical address. Only the path and query are
      // copied (never the request line as written), so the target cannot be steered elsewhere.
      if (
        readOnly &&
        !isApi &&
        url.pathname !== "/healthz" &&
        canonicalOrigin !== undefined &&
        legacyHosts.has(hostnameOf(req.headers.host)) &&
        hostnameOf(req.headers.host) !== new URL(canonicalOrigin).hostname
      ) {
        res.writeHead(308, {
          location: `${canonicalOrigin}${url.pathname}${url.search}`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        });
        res.end();
        return;
      }
      // The static files by exact path, and the one page for each screen the browser app owns.
      const page = readOnly
        ? clientRouteKind(url.pathname) === null
          ? pages.get(url.pathname)
          : pages.get("/")
        : undefined;
      if (page !== undefined) {
        // Revalidate on every visit, but answer 304 with no body while the file is unchanged.
        const headers = { ...PAGE_HEADERS, etag: page.etag };
        if (req.headers["if-none-match"]?.split(",").some((t) => t.trim() === page.etag) === true) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": page.type, ...headers });
        res.end(req.method === "HEAD" ? undefined : page.body);
        return;
      }
      const segments = url.pathname.split("/").filter((s) => s !== "");
      let matched: { route: Route; params: Record<string, string> } | undefined;
      let pathKnown = false;
      for (const r of routes) {
        if (r.segments.length !== segments.length) continue;
        const params: Record<string, string> = {};
        let ok = true;
        for (const [i, want] of r.segments.entries()) {
          const got = segments[i] ?? "";
          if (want.startsWith(":")) {
            try {
              params[want.slice(1)] = decodeURIComponent(got);
            } catch {
              throw new HttpProblem(400, "invalid_request", "bad percent-encoding in the path");
            }
          } else if (want !== got) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        pathKnown = true;
        if (r.method === req.method) {
          matched = { route: r, params };
          break;
        }
      }
      if (matched === undefined) {
        // A page that does not exist gets a small styled 404. API paths, and anything that is not a
        // GET or HEAD, keep the JSON answer.
        if (readOnly && !isApi && !pathKnown) {
          res.writeHead(404, {
            "content-type": "text/html; charset=utf-8",
            ...PAGE_HEADERS,
          });
          res.end(req.method === "HEAD" ? undefined : NOT_FOUND_PAGE);
          return;
        }
        throw pathKnown
          ? new HttpProblem(405, "method_not_allowed", "method not allowed")
          : new HttpProblem(404, "not_found", "not found");
      }
      const unsafe = req.method !== "GET" && req.method !== "HEAD";
      const ip = clientIp(req, depth);
      const token = readCookie(req, cookieName);
      if (unsafe && !sameOrigin(req, token !== "")) {
        const origin = req.headers.origin;
        const site = req.headers["sec-fetch-site"];
        refusals.note(
          Array.isArray(origin) ? origin.join(",") : origin,
          Array.isArray(site) ? site.join(",") : site,
        );
        // The visitor gets no detail about the configuration, and the page words it for them.
        throw new HttpProblem(403, "request_not_verified", "this request could not be verified");
      }
      // Sign in before reading the body, so a client without a session cannot make the server
      // read a large one. Routes that need no session take a much smaller body.
      let user: UserView | null = null;
      if (!matched.route.open) {
        user = await auth.authenticate(token);
        if (user === null) throw new HttpProblem(401, "unauthenticated", "sign in first");
        if (
          user.guest !== undefined &&
          GUEST_BLOCKED_ROUTES.has(`${matched.route.method} ${matched.route.path}`)
        )
          throw new HttpProblem(403, "guest_not_allowed", "not available in a guest session");
      }
      const body = unsafe
        ? await readBody(req, matched.route.open ? OPEN_BODY_MAX : MAX_BODY)
        : undefined;
      const result = await matched.route.handler({
        params: matched.params,
        query: url.searchParams,
        body,
        user: user ?? { id: "", email: "", emailVerified: false },
        ip,
        ipKey: limiterIp(ip),
        token,
        req,
      });
      send(res, result);
    } catch (error) {
      const problem = toProblem(error);
      send(res, {
        status: problem.status,
        body: { error: { code: problem.code, message: problem.message, ...problem.extra } },
        headers: problem.headers,
      });
    }
  };

  return createServer((req, res) => {
    void handle(req, res);
  });
}
