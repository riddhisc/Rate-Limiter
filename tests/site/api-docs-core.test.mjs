import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  API_ORIGIN,
  DEMO_KEY,
  READ_KEY,
  TRYABLE,
  buildTryRequest,
  checkBodyFor,
  exampleFor,
  isDocument,
  operations,
  plainText,
  resolveRef,
  schemaRows,
} from "../../site/assets/api-docs-core.js";

const doc = JSON.parse(readFileSync("site/assets/openapi.json", "utf8"));
const ops = operations(doc);
const byId = (id) => ops.find((o) => o.id === id);

test("the snapshot is an OpenAPI document with every operation listed", () => {
  assert.equal(isDocument(doc), true);
  assert.equal(isDocument({}), false);
  assert.equal(isDocument(null), false);
  const expected = Object.values(doc.paths).reduce((n, item) => n + Object.keys(item).length, 0);
  assert.equal(ops.length, expected);
});

test("every tryable operation exists in the snapshot", () => {
  for (const id of Object.keys(TRYABLE)) assert.ok(byId(id), id + " is not in the snapshot");
  assert.equal(byId("post /v1/check").tryable, true);
  assert.equal(byId("get /metrics").tryable, false);
});

test("only the two public demo keys are ever sent", () => {
  const keys = new Set(Object.values(TRYABLE).map((r) => r.key));
  assert.deepEqual([...keys].sort(), [DEMO_KEY, READ_KEY, null].sort());
});

test("resolveRef follows local references and refuses anything else", () => {
  assert.equal(resolveRef(doc, "#/components/schemas/Problem")?.type, "object");
  assert.equal(resolveRef(doc, "#/components/schemas/Nope"), undefined);
  assert.equal(resolveRef(doc, "https://evil.example/x.json"), undefined);
});

test("exampleFor uses examples, defaults and enums", () => {
  const body = exampleFor(doc, { $ref: "#/components/schemas/CheckRequest" });
  assert.deepEqual(Object.keys(body).sort(), ["method", "route", "subject"]);
  assert.equal(body.route, "/api/login");
  assert.equal(exampleFor(doc, { type: "string", enum: ["a", "b"] }), "a");
  assert.equal(exampleFor(doc, { type: "integer", default: 200 }), 200);
});

test("plainText turns markdown into text and leaves markup alone", () => {
  assert.equal(
    plainText("**Try it:** see `POST /v1/check` [here](https://x.test)"),
    "Try it: see POST /v1/check here",
  );
  assert.equal(plainText("<img src=x onerror=alert(1)>"), "<img src=x onerror=alert(1)>");
});

test("schemaRows lists required fields", () => {
  const check = schemaRows(doc).find((s) => s.name === "CheckRequest");
  assert.ok(check);
  assert.equal(check.rows.find((r) => r.field === "route").required, true);
  assert.equal(check.rows.find((r) => r.field === "plan").required, false);
});

test("buildTryRequest targets the live API with the demo key and the visitor body", () => {
  const op = byId("post /v1/check");
  const { url, init } = buildTryRequest(op, checkBodyFor("docs-abc"));
  assert.equal(url, API_ORIGIN + "/v1/check");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.authorization, "Bearer " + DEMO_KEY);
  assert.equal(JSON.parse(init.body).subject.value, "docs-abc");
});

test("buildTryRequest adds query values, sends the read key, and skips the key for health checks", () => {
  const { url, init } = buildTryRequest(byId("get /v1/decisions/recent"), "", { limit: "5" });
  assert.equal(url, API_ORIGIN + "/v1/decisions/recent?limit=5");
  assert.equal(init.headers.authorization, "Bearer " + READ_KEY);
  assert.equal(init.body, undefined);
  const health = buildTryRequest(byId("get /healthz"), "");
  assert.equal(health.init.headers.authorization, undefined);
});

test("buildTryRequest refuses operations off the allow list and bad JSON", () => {
  assert.throws(() => buildTryRequest(byId("post /v1/check/release"), "{}"), /cannot be tried/);
  assert.throws(() => buildTryRequest(byId("get /metrics"), ""), /cannot be tried/);
  assert.throws(() => buildTryRequest(byId("post /v1/check"), "{nope"), SyntaxError);
});

test("a path from a hostile document cannot redirect the request off the API origin", () => {
  const evil = { ...byId("get /healthz"), path: "//evil.example/x" };
  const { url } = buildTryRequest(evil, "");
  assert.ok(url.startsWith(API_ORIGIN + "/") || new URL(url).origin === API_ORIGIN);
});

test("the script-module snapshot holds the same document as the JSON file", async () => {
  const mod = (await import("../../site/assets/openapi-snapshot.js")).default;
  assert.deepEqual(mod, doc);
});
