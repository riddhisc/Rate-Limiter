// Wiring only: connections, background timers and the HTTP listener. The logic it starts is tested.
import { RedisDataPlanePublisher } from "@gatekeeper/core";
import { ControlPlane, PostgresControlStore } from "@gatekeeper/control-plane";
import { Redis } from "ioredis";
import pg from "pg";
import { createApp } from "./app.js";
import { PostgresAuthStore } from "./auth-store.js";
import { AuthService } from "./auth.js";
import { IoRedisClient } from "./ioredis-client.js";
import { toSqlPool } from "./pg-adapter.js";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`missing required env var ${name}`);
  return v;
}

// Two database logins (ADR-017): the app role serves users, the system role serves cross-tenant jobs.
const appPool = new pg.Pool({ connectionString: requireEnv("DATABASE_URL") });
const systemPool = new pg.Pool({ connectionString: requireEnv("SYSTEM_DATABASE_URL"), max: 3 });
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");

const store = new PostgresControlStore({ pool: toSqlPool(appPool), system: toSqlPool(systemPool) });
const cp = new ControlPlane({
  store,
  publisher: new RedisDataPlanePublisher(new IoRedisClient(redis)),
  pepper: requireEnv("KEY_PEPPER"),
});
const auth = new AuthService({ store: new PostgresAuthStore(toSqlPool(appPool)) });

const origin = process.env.DASHBOARD_ORIGIN;
const server = createApp({
  cp,
  auth,
  ...(origin === undefined || origin === "" ? {} : { origin }),
  secureCookies: process.env.COOKIE_SECURE !== "false",
  trustedProxyDepth: Number(process.env.TRUSTED_PROXY_DEPTH ?? 0),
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

const port = Number(process.env.PORT ?? 3002);
server.listen(port, () => {
  console.log(`dashboard api listening on :${String(port)}`);
});
