// One brand: the dashboard must look and read like the site. These tests read both and fail when
// the navigation, the shared colours or the way back to the site drift apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const siteIndex = read("site/index.html");
const siteCss = read("site/assets/style.css");
const dashJs = read("apps/dashboard/public/app.js");
const dashCss = read("apps/dashboard/public/style.css");
const dashHtml = read("apps/dashboard/public/index.html");

const PAGES = [
  "api-docs",
  "architecture",
  "attack-lab",
  "dashboard",
  "index",
  "integrate",
  "live",
  "replay",
  "simulator",
];

function siteNav(html) {
  const nav = /<nav class="links"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
  return [...nav.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a/g)].map((m) => [
    m[2].trim(),
    m[1],
  ]);
}

function dashNav() {
  const block = /const NAV = \[([\s\S]*?)\n\];/.exec(dashJs)?.[1] ?? "";
  return [...block.matchAll(/\["([^"]+)",\s*(null|"[^"]+")\]/g)].map((m) => [
    m[1],
    m[2] === "null" ? null : m[2].slice(1, -1),
  ]);
}

test("every site page has the same eight links in the same order", () => {
  const expected = siteNav(siteIndex);
  assert.equal(expected.length, 8);
  for (const page of PAGES) {
    assert.deepEqual(siteNav(read(`site/${page}.html`)), expected, `${page}.html`);
  }
});

test("the dashboard navigation is the site navigation, with the dashboard as its own entry", () => {
  const fromSite = siteNav(siteIndex);
  const fromDash = dashNav();
  assert.deepEqual(
    fromDash.map(([label]) => label),
    fromSite.map(([label]) => label),
  );
  for (const [i, [label, page]] of fromDash.entries()) {
    if (label === "Dashboard") assert.equal(page, null);
    else assert.equal(page, fromSite[i][1], label);
  }
  assert.deepEqual(
    fromSite.map(([label]) => label),
    [
      "Live demo",
      "Attack lab",
      "Simulator",
      "Replay",
      "Dashboard",
      "API docs",
      "Architecture",
      "Use it",
    ],
  );
});

test("the dashboard links back to the site and to the API docs page on the site", () => {
  assert.match(dashJs, /Back to the Gatekeeper site/);
  assert.match(dashJs, /\$\{SITE_URL\}api-docs\.html/);
  assert.match(dashJs, /const SITE_URL = "https:\/\/riddhisc\.github\.io\/Rate-Limiter\/"/);
});

function tokens(css, selector) {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `${selector} not found`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  return new Map([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

test("the shared colours are the same on the site and the dashboard, in light and dark", () => {
  const shared = ["--bg", "--bg2", "--text", "--muted", "--line", "--accent", "--accent2", "--ok"];
  const light = [tokens(siteCss, ":root {"), tokens(dashCss, ":root {")];
  const dark = [
    tokens(siteCss, ':root[data-theme="dark"]'),
    tokens(dashCss, ':root[data-theme="dark"]'),
  ];
  for (const [site, dash] of [light, dark]) {
    for (const name of shared) assert.equal(dash.get(name), site.get(name), name);
    assert.equal(dash.get("--panel"), site.get("--surface"));
    assert.equal(dash.get("--accent-text"), site.get("--accent-text"));
  }
});

test("the dashboard uses the site's font stack, favicon and theme storage key", () => {
  assert.match(dashCss, /system-ui,\s*-apple-system,\s*"Segoe UI",\s*Roboto,\s*sans-serif/);
  const icon = (html) => /rel="icon"\s+href="([^"]+)"/.exec(html)?.[1];
  assert.ok(icon(siteIndex));
  assert.equal(icon(dashHtml), icon(siteIndex));
  assert.match(dashJs, /localStorage\.setItem\("gk-theme"/);
  assert.match(read("site/assets/site.js"), /gk-theme/);
  assert.equal(read("apps/dashboard/public/theme-init.js"), read("site/assets/theme-init.js"));
});

test("every site footer names the real dashboard and warns about the wake-up and email", () => {
  for (const page of PAGES) {
    const html = read(`site/${page}.html`).replace(/\s+/g, " ");
    assert.match(html, /Open the real dashboard/, page);
    assert.match(html, /about a minute to wake up/, page);
    assert.match(html, /sign-up emails only reach the owner until a domain is verified/, page);
    const nav = /<nav class="links"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
    assert.ok(!nav.includes("onrender.com"), `${page}: top navigation stays free of onrender.com`);
  }
});

test("the dashboard shell never hands a null to replaceChildren (it would print the word null)", () => {
  assert.match(
    dashJs,
    /root\.replaceChildren\(\.\.\.screen\.filter\(\(node\) => node !== null\)\)/,
  );
  assert.doesNotMatch(dashJs, /root\.replaceChildren\(\s*header/);
});
