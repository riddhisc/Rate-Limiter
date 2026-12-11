import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LiveConfig,
  RedisDataPlanePublisher,
  RedisLimiter,
  snapshotKey,
  versionKey,
} from "@riddhisc/gatekeeper-core";
import {
  connect,
  startRedis,
  type RedisHarness,
  type RespClient,
} from "@riddhisc/gatekeeper-core/testing";
import { ControlPlane } from "../../../packages/control-plane/src/control-plane.js";
import { MemoryControlStore } from "../../../packages/control-plane/src/memory-store.js";
import type { Actor } from "../../../packages/control-plane/src/types.js";
import { KeyAuthenticator } from "../../../apps/api/src/auth.js";
import { CheckService } from "../../../apps/api/src/check-service.js";
import { handleCheck, type HandlerDeps } from "../../../apps/api/src/handlers.js";
import { Metrics } from "../../../apps/api/src/metrics.js";

const PEPPER = "exit-pepper";
const rule = (limit: number) => ({
  id: "login",
  routes: ["/api/login"],
  algorithm: "fixed_window",
  limit,
  windowMs: 3_600_000,
});

let harness: RedisHarness;
let controlRedis: RespClient;
let dataRedis: RespClient;
let cp: ControlPlane;
let admin: Actor;
let projectId: string;
let apiKey: string;
let keyId: string;
let live: LiveConfig;
let deps: HandlerDeps;
let auth: KeyAuthenticator;
let store: MemoryControlStore;

beforeAll(async () => {
  harness = await startRedis();
  controlRedis = await connect(harness);
  dataRedis = await connect(harness);

  store = new MemoryControlStore();
  cp = new ControlPlane({
    store,
    publisher: new RedisDataPlanePublisher(controlRedis),
    pepper: PEPPER,
  });
  const org = await cp.createOrg("u1", "Exit Org", `exit-${Date.now().toString(36)}`);
  admin = { userId: "u1", orgId: org.id };
  const { project } = await cp.createProject(admin, { slug: "app", name: "App" });
  projectId = project.id;
  const created = await cp.createApiKey(admin, projectId, { label: "k", scopes: ["check"] });
  apiKey = created.key;
  keyId = created.apiKey.id;
  await cp.createRule(admin, projectId, rule(3));

  // The data plane: a separate Redis connection, no access to Postgres/control plane objects.
  live = new LiveConfig({ redis: dataRedis, pollMs: 500 });
  await live.start();
  auth = new KeyAuthenticator({ redis: dataRedis, pepper: PEPPER }); // default 30s cache TTL
  await auth.subscribeToInvalidations();
  const metrics = new Metrics();
  deps = {
    auth,
    projects: { get: (id) => live.get(id) },
    service: new CheckService({
      limiter: new RedisLimiter({ redis: dataRedis }),
      challengeSecret: "s",
      metrics,
    }),
    metrics,
  };
});
afterAll(async () => {
  live.stop();
  controlRedis.close();
  dataRedis.close();
  await harness.stop();
});

const hit = async (
  subject: string,
): Promise<{ status: number; decision?: string; limit?: number }> => {
  const r = await handleCheck(deps, {
    authorization: `Bearer ${apiKey}`,
    body: { subject: { type: "user", value: subject }, route: "/api/login", method: "POST" },
  });
  const body = r.body as { decision?: string; limit?: number } | null;
  return {
    status: r.status,
    ...(body?.decision === undefined ? {} : { decision: body.decision }),
    ...(body?.limit === undefined ? {} : { limit: body.limit }),
  };
};

describe("exit check: editing a rule changes enforcement in under 5 seconds, no redeploy", () => {
  it("raising a limit takes effect on the very next check after propagation, within the 5s budget", async () => {
    const decisions: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++) decisions.push((await hit("alice")).decision);
    expect(decisions).toEqual(["allow", "allow", "allow", "deny"]);

    const t0 = Date.now();
    const current = await cp.getRule(admin, projectId, "login");
    await cp.updateRule(admin, projectId, "login", rule(6), { ifMatch: current.version });

    let after = await hit("alice");
    while (after.limit !== 6 && Date.now() - t0 < 5000) {
      await new Promise((r) => setTimeout(r, 25));
      after = await hit("alice");
    }
    const elapsed = Date.now() - t0;
    expect(after.limit).toBe(6);
    expect(after.decision).toBe("allow"); // 4 used of the new 6 in the same window
    expect(elapsed).toBeLessThan(5000);
    console.log(`propagation (pub/sub): ${String(elapsed)}ms`);
  });

  it("still converges within 5s when the pub/sub message is lost (version poll safety net)", async () => {
    // Simulate a lost notification: write the snapshot + version directly, without PUBLISH.
    const current = await cp.getRule(admin, projectId, "login");
    const silent = new ControlPlane({
      store,
      publisher: {
        publishSnapshot: async (config) => {
          await controlRedis.set(snapshotKey(config.id), JSON.stringify(config));
          await controlRedis.set(versionKey(config.id), String(config.version));
        },
        setKeyProjection: () => Promise.resolve(),
        revokeKey: () => Promise.resolve(),
      },
      pepper: PEPPER,
    });
    const t0 = Date.now();
    await silent.updateRule(admin, projectId, "login", rule(9), { ifMatch: current.version });
    let after = await hit("bob");
    while (after.limit !== 9 && Date.now() - t0 < 5000) {
      await new Promise((r) => setTimeout(r, 50));
      after = await hit("bob");
    }
    expect(after.limit).toBe(9);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe("key revocation reaches the data plane despite a 30s auth cache", () => {
  it("a revoked key is rejected within 5s", async () => {
    expect((await hit("carol")).status).toBe(200); // warms the 30s positive cache
    const t0 = Date.now();
    await cp.revokeApiKey(admin, projectId, keyId);
    let status = (await hit("carol")).status;
    while (status !== 401 && Date.now() - t0 < 5000) {
      await new Promise((r) => setTimeout(r, 25));
      status = (await hit("carol")).status;
    }
    expect(status).toBe(401);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
