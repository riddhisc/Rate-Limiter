// The dashboard moved to its own domain. These tests pin where every dashboard link and the content
// security policy point, so a half-finished move cannot ship. The old onrender.com address is kept
// in connect-src only for the rollback window described in docs/runbooks/custom-domain.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const pages = readdirSync(new URL("../../site/", import.meta.url)).filter((f) =>
  f.endsWith(".html"),
);

const API = "https://gatekeeper-api-f0xw.onrender.com";
const NEW = "https://gatekeeper-app.riddhichavan.com";
const OLD = "https://gatekeeper-dashboard.onrender.com";
const SITE = "https://gatekeeper.riddhichavan.com/";

function connectSrc(html) {
  const meta = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html);
  assert.ok(meta, "has a content security policy");
  const part = meta[1]
    .split(";")
    .map((p) => p.trim())
    .find((p) => p.startsWith("connect-src"));
  return part.split(/\s+/).slice(1);
}

test("every page's connect-src lists exactly the API, the new dashboard and the old dashboard", () => {
  assert.equal(pages.length, 9);
  for (const page of pages) {
    const origins = connectSrc(read(`site/${page}`));
    assert.deepEqual(origins, [API, NEW, OLD], page);
    for (const origin of origins) {
      assert.match(origin, /^https:\/\/[a-z0-9.-]+$/, `${page}: only exact https origins`);
      assert.ok(!origin.includes("*"), `${page}: no wildcard`);
    }
  }
});

test("every link to the dashboard goes to the new address, and none to the old one", () => {
  for (const page of pages) {
    const html = read(`site/${page}`).replace(
      /<meta\s+http-equiv="Content-Security-Policy"[^>]*>/,
      "",
    );
    assert.ok(!html.includes(OLD), `${page}: no link to the old dashboard address`);
    const links = [
      ...html.matchAll(/href="(https:\/\/gatekeeper-app\.riddhichavan\.com[^"]*)"/g),
    ].map((m) => m[1]);
    assert.ok(links.length >= 1, `${page}: has a link to the dashboard (the footer)`);
    for (const link of links)
      assert.match(link, new RegExp(`^${NEW}(/#/try)?$`), `${page}: ${link}`);
  }
});

test("the try-the-dashboard buttons open the guest page on the new address", () => {
  for (const page of ["index.html", "dashboard.html"])
    assert.ok(read(`site/${page}`).includes(`href="${NEW}/#/try"`), page);
});

test("the warm-up script probes the new dashboard address", () => {
  const code = read("site/assets/warmup-core.js");
  assert.ok(code.includes(`origin: "${NEW}"`));
  assert.ok(!code.includes(OLD));
});

test("the dashboard links back to the site on the custom domain", () => {
  const code = read("apps/dashboard/public/app.js");
  assert.ok(code.includes(`const SITE_URL = "${SITE}"`));
  assert.ok(!code.includes("github.io"));
});
