import { describe, expect, it } from "vitest";
import { selectRule } from "./route-match.js";
import { makeRule } from "./test-support.js";

describe("selectRule", () => {
  const login = makeRule({ id: "login", routes: ["/api/login"], methods: ["POST"] });
  const user = makeRule({ id: "user", routes: ["/api/users/:id"] });
  const me = makeRule({ id: "me", routes: ["/api/users/me"] });
  const ai = makeRule({ id: "ai", routes: ["/api/ai/*"] });
  const all = makeRule({ id: "all", routes: ["/*"] });
  const rules = [all, login, user, me, ai];

  it("prefers literal over param over wildcard, regardless of order", () => {
    expect(selectRule(rules, "/api/users/me", "GET")?.id).toBe("me");
    expect(selectRule(rules, "/api/users/42", "GET")?.id).toBe("user");
    expect(selectRule(rules, "/api/ai/chat/stream", "POST")?.id).toBe("ai");
    expect(selectRule(rules, "/health", "GET")?.id).toBe("all");
  });
  it("honours methods and ignores query strings and trailing slashes", () => {
    expect(selectRule(rules, "/api/login", "POST")?.id).toBe("login");
    expect(selectRule(rules, "/api/login", "GET")?.id).toBe("all");
    expect(selectRule(rules, "/api/login/?next=/x", "post")?.id).toBe("login");
  });
  it("returns undefined when nothing matches", () => {
    expect(selectRule([login], "/other", "GET")).toBeUndefined();
  });
});
