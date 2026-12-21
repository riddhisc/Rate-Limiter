// Wiring only: connections, background timers and the HTTP listener. The logic it starts is tested.
import { RedisDataPlanePublisher } from "@riddhisc/gatekeeper-core";
import { ControlPlane, PostgresControlStore } from "@gatekeeper/control-plane";
import { Redis } from "ioredis";
import pg from "pg";
import { createApp } from "./app.js";
import { PostgresAuthStore } from "./auth-store.js";
import { AuthService } from "./auth.js";
import { reapGuests } from "./guest.js";
import { IoRedisClient } from "./ioredis-client.js";
import { createMailer, isProduction } from "./mailer.js";
import { loadSecretBox } from "./mfa-crypto.js";
import { migrate, migrationsDir } from "./migrate.js";
import { toSqlPool } from "./pg-adapter.js";
import { allowedOriginsLine, canonicalOrigin, parseLegacyHosts, parseOrigins } from "./origins.js";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`missing required env var ${name}`);
  return v;
}

// Two database logins (ADR-017): the app login serves users, the system login serves cross-tenant jobs.
// The app login must be a member of gatekeeper_app (tenant data) and gatekeeper_auth (accounts only).
const appPool = new pg.Pool({ connectionString: requireEnv("DATABASE_URL") });
const systemPool = new pg.Pool({ connectionString: requireEnv("SYSTEM_DATABASE_URL"), max: 3 });
// On a host with no separate release step (Render free tier) the server brings the schema up itself.
if (process.env.RUN_MIGRATIONS === "true")
  await migrate(systemPool, migrationsDir(process.env), (line) => {
    console.log(`[migrate] ${line}`);
  });
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");

const store = new PostgresControlStore({ pool: toSqlPool(appPool), system: toSqlPool(systemPool) });
const cp = new ControlPlane({
  store,
  publisher: new RedisDataPlanePublisher(new IoRedisClient(redis)),
  pepper: requireEnv("KEY_PEPPER"),
});
// One address, or a short comma-separated list while the dashboard answers on two (origins.ts).
// The first entry is the one used in emailed links.
const origins = parseOrigins(process.env.DASHBOARD_ORIGIN, isProduction(process.env));
const origin = canonicalOrigin(origins);
// Old host names whose pages redirect to the first origin. Empty by default; see the custom-domain runbook.
const legacyHosts = parseLegacyHosts(process.env.LEGACY_HOSTS, origin);
console.log(allowedOriginsLine(origins));
if (legacyHosts.length > 0)
  console.log(`legacy hosts redirecting pages to ${origin ?? ""}: ${legacyHosts.join(", ")}`);
// Emailed links need the public address; in production the server also needs a real email sender.
if (isProduction(process.env) && origin === undefined)
  throw new Error("missing required env var DASHBOARD_ORIGIN (used in emailed links)");
const mailer = createMailer(process.env); // throws in production without RESEND_API_KEY
// Throws in production without a valid MFA_ENCRYPTION_KEY, so a server that cannot protect second
// factors never starts. Outside production a missing key gives a fixed development key.
const mfaKeys = loadSecretBox(process.env, isProduction(process.env));
if (mfaKeys.warning !== undefined) console.warn(mfaKeys.warning);
const auth = new AuthService({
  store: new PostgresAuthStore(toSqlPool(appPool), "gatekeeper_auth"),
  mailer,
  mfa: mfaKeys.box,
  ...(origin === undefined ? {} : { baseUrl: origin }),
});

// Guest sessions (ADR-022) are off unless DEMO_ENABLED=true. The cap is the most guest organizations
// that may exist at once; past it a visitor is told the demo is full.
const demoEnabled = process.env.DEMO_ENABLED === "true";
const server = createApp({
  ...(demoEnabled ? { demo: { maxGuests: Number(process.env.DEMO_MAX_GUESTS ?? 40) } } : {}),
  cp,
  auth,
  ...(origins.length === 0 ? {} : { origins }),
  ...(legacyHosts.length === 0 ? {} : { legacyHosts }),
  logLine: (line) => {
    console.warn(`[dashboard] ${line}`);
  },
  secureCookies: process.env.COOKIE_SECURE !== "false",
  trustedProxyDepth: Number(process.env.TRUSTED_PROXY_DEPTH ?? 0),
  requireVerifiedEmail: process.env.REQUIRE_VERIFIED_EMAIL !== "false",
});

const every = (ms: number, name: string, job: () => Promise<unknown>): void => {
  setInterval(() => {
    job().catch((error: unknown) => {
      console.warn(`[${name}]`, error);
    });
  }, ms).unref();
};
every(5_000, "outbox", () => cp.flush(null));
every(60_000, "rotations", () => cp.systemFinalizeRotations());
every(3_600_000, "sessions", () => auth.sweepExpired());
// Runs even when guest mode is off, so guests from an earlier run are still cleaned up.
every(60_000, "guests", () => reapGuests({ auth, cp }));

const port = Number(process.env.PORT ?? 3002);
server.listen(port, () => {
  console.log(`dashboard api listening on :${String(port)}`);
});
