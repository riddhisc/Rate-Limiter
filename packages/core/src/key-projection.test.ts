import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hashApiKey,
  parseApiKey,
  readKeyProjection,
  revokeKeyProjection,
  writeKeyProjection,
} from "./key-projection.js";
import { signChallengeToken, verifyChallengeToken } from "./challenge-token.js";
import { buildKeys, monthlyPeriod, subjectTag } from "./keys.js";
import { connect, startRedis, type RedisHarness } from "./test-support/redis-harness.js";
import type { RespClient } from "./test-support/resp-client.js";

const KEY = "gk_test_abcd1234_" + "x".repeat(32);

describe("api keys", () => {
  it("parses well-formed keys and rejects malformed ones", () => {
    expect(parseApiKey(KEY)).toEqual({ env: "test", prefix: "abcd1234" });
    expect(parseApiKey("gk_prod_abcd1234_" + "x".repeat(32))).toBeNull();
    expect(parseApiKey("gk_test_short_x")).toBeNull();
  });
  it("hashes deterministically and depends on the pepper", () => {
    expect(hashApiKey(KEY, "p1")).toBe(hashApiKey(KEY, "p1"));
    expect(hashApiKey(KEY, "p1")).not.toBe(hashApiKey(KEY, "p2"));
    expect(hashApiKey(KEY, "p1")).toHaveLength(64);
  });
});

describe("key projection in real Redis", () => {
  let harness: RedisHarness;
  let client: RespClient;
  beforeAll(async () => {
    harness = await startRedis();
    client = await connect(harness);
  });
  afterAll(async () => {
    client.close();
    await harness.stop();
  });

  it("round-trips and disappears on revoke", async () => {
    const hash = hashApiKey(KEY, "pepper-" + Date.now().toString());
    await writeKeyProjection(client, hash, {
      keyId: "k1",
      projectId: "p1",
      scopes: ["check"],
      status: "active",
    });
    expect(await readKeyProjection(client, hash)).toEqual({
      keyId: "k1",
      projectId: "p1",
      scopes: ["check"],
      status: "active",
    });
    await revokeKeyProjection(client, hash);
    expect(await readKeyProjection(client, hash)).toBeNull();
  });
});

describe("challenge tokens", () => {
  const claims = { sub: "s", pid: "p", rid: "r", jti: "j", exp: 2_000, mult: 2 };
  const expected = { projectId: "p", subject: "s", ruleId: "r", nowMs: 1_000_000 };
  it("verifies a good token", () => {
    expect(verifyChallengeToken("secret", signChallengeToken("secret", claims), expected)).toEqual(
      claims,
    );
  });
  it("rejects wrong secret, expiry, project, subject and tampering", () => {
    const token = signChallengeToken("secret", claims);
    expect(verifyChallengeToken("other", token, expected)).toBeNull();
    expect(verifyChallengeToken("secret", token, { ...expected, nowMs: 2_000_000 })).toBeNull();
    expect(verifyChallengeToken("secret", token, { ...expected, projectId: "q" })).toBeNull();
    expect(verifyChallengeToken("secret", token, { ...expected, subject: "t" })).toBeNull();
    expect(verifyChallengeToken("secret", token, { ...expected, ruleId: "other" })).toBeNull();
    const [v, , sig] = token.split(".") as [string, string, string];
    const forged = Buffer.from(JSON.stringify({ ...claims, mult: 100 })).toString("base64url");
    expect(verifyChallengeToken("secret", `${v}.${forged}.${sig}`, expected)).toBeNull();
    expect(verifyChallengeToken("secret", "garbage", expected)).toBeNull();
  });
});

describe("keys", () => {
  it("shares one hash tag per subject and rejects unsafe ids", () => {
    const tag = subjectTag("p1", "ip", "1.2.3.4");
    const k = buildKeys(tag, "rule-1", "202612");
    for (const key of [k.state, k.ban, k.viol, k.quota])
      expect(key.startsWith(`gk:{${tag}}:`)).toBeTruthy();
    expect(() => buildKeys(tag, "bad:id", "202612")).toThrow();
  });
  it("computes UTC month periods", () => {
    expect(monthlyPeriod(Date.UTC(2026, 11, 31, 23, 59))).toEqual({
      key: "202612",
      resetsAtMs: Date.UTC(2027, 0, 1),
    });
  });
});
