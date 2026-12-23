// The addresses live in site/assets/config.js. These tests pin where every link, script and the
// content security policy point, so a half-finished move cannot ship. The old onrender.com app
// address is kept in connect-src only for the rollback window described in
// docs/runbooks/custom-domain.md (while OLD_APP_ORIGIN is set).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { API_ORIGIN, APP_ORIGIN, OLD_APP_ORIGIN, SITE_ORIGIN } from "../../site/assets/config.js";
import { SERVICES } from "../../site/assets/warmup-core.js";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const pages = readdirSync(new URL("../../site/", import.meta.url)).filter((f) =>
  f.endsWith(".html"),
);

function connectSrc(html) {
  const meta = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html);
  assert.ok(meta, "has a content security policy");
  const part = meta[1]
    .split(";")
    .map((p) => p.trim())
    .find((p) => p.startsWith("connect-src"));
  return part.split(/\s+/).slice(1);
}

test("the config names three https origins and the old app address only for the rollback window", () => {
  for (const origin of [SITE_ORIGIN, APP_ORIGIN, API_ORIGIN])
    assert.match(origin, /^https:\/\/[a-z0-9.-]+$/);
  assert.ok(OLD_APP_ORIGIN === null || /^https:\/\/[a-z0-9.-]+$/.test(OLD_APP_ORIGIN));
  assert.equal(new Set([SITE_ORIGIN, APP_ORIGIN, API_ORIGIN]).size, 3);
});

test("every page's connect-src lists exactly the API, the app and (while set) the old app", () => {
  assert.equal(pages.length, 9);
  const expected = [API_ORIGIN, APP_ORIGIN, ...(OLD_APP_ORIGIN === null ? [] : [OLD_APP_ORIGIN])];
  for (const page of pages) {
    const origins = connectSrc(read(`site/${page}`));
    assert.deepEqual(origins, expected, page);
    for (const origin of origins) {
      assert.match(origin, /^https:\/\/[a-z0-9.-]+$/, `${page}: only exact https origins`);
      assert.ok(!origin.includes("*"), `${page}: no wildcard`);
    }
  }
});

test("every link to the app goes to the app origin, and none to the old address", () => {
  for (const page of pages) {
    const html = read(`site/${page}`).replace(
      /<meta\s+http-equiv="Content-Security-Policy"[^>]*>/,
      "",
    );
    if (OLD_APP_ORIGIN !== null) assert.ok(!html.includes(OLD_APP_ORIGIN), `${page}: old address`);
    const links = [...html.matchAll(/href="(https:\/\/gatekeeper-app\.[^"]*)"/g)].map((m) => m[1]);
    assert.ok(links.length >= 1, `${page}: has a link to the app`);
    for (const link of links) {
      assert.ok(link.startsWith(APP_ORIGIN), `${page}: ${link}`);
      // Old hash links still work for a while, but the site itself uses the real paths.
      assert.ok(!link.includes("#/"), `${page}: ${link} is a hash link`);
    }
  }
});

test("the demo buttons open /demo on the app", () => {
  for (const page of ["index.html", "dashboard.html"])
    assert.ok(read(`site/${page}`).includes(`href="${APP_ORIGIN}/demo"`), page);
});

test("the warm-up script probes the addresses from the config", () => {
  assert.deepEqual(
    SERVICES.map((s) => [s.id, s.origin]),
    [
      ["api", API_ORIGIN],
      ["dashboard", APP_ORIGIN],
    ],
  );
  assert.ok(!read("site/assets/warmup-core.js").includes("onrender"));
});

test("the dashboard links back to the site on the custom domain", () => {
  const code = read("apps/dashboard/web/src/app/config.ts");
  assert.ok(code.includes(`const SITE_URL = "${SITE_ORIGIN}/"`));
  assert.ok(!code.includes("github.io"));
});
