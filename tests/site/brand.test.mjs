// One brand: the dashboard must look and read like the site. These tests read both and fail when
// the navigation, the shared colours or the way back to the site drift apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const siteIndex = read("site/index.html");
const siteCss = read("site/assets/style.css");
/** The dashboard script: app.js plus every module's source in web/src/app/, as one string. */
function readDashboardScript() {
  const dir = new URL("../../apps/dashboard/web/src/app/", import.meta.url);
  const parts = [read("apps/dashboard/public/app.js")];
  for (const file of readdirSync(dir).sort())
    if (file.endsWith(".ts")) parts.push(readFileSync(new URL(file, dir), "utf8"));
  return parts.join("\n");
}
const dashJs = readDashboardScript();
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
  // The two account links that only show in the mobile menu are not part of the site's own menu.
  return [...nav.matchAll(/<a\b([^>]*)href="([^"]+)"[^>]*>([^<]+)<\/a/g)]
    .filter((m) => !m[1].includes("nav-mobile") && !/class="nav-mobile"/.test(m[0]))
    .map((m) => [m[3].trim(), m[2]]);
}

test("every site page has the same eight links in the same order", () => {
  const expected = siteNav(siteIndex);
  assert.equal(expected.length, 8);
  for (const page of PAGES) {
    assert.deepEqual(siteNav(read(`site/${page}.html`)), expected, `${page}.html`);
  }
});

test("the dashboard header is an app header: it does not repeat the site menu", () => {
  const labels = siteNav(siteIndex).map(([label]) => label);
  assert.equal(labels.length, 8);
  assert.doesNotMatch(dashJs, /const NAV = \[/);
  // None of the site's own menu entries is drawn in the app header, and "Dashboard" is not highlighted.
  const header = /function appHeader\(\): HTMLElement \{[\s\S]*?\n\}\n/.exec(dashJs)?.[0] ?? "";
  assert.ok(header.length > 500, "appHeader not found");
  for (const label of ["Live demo", "Attack lab", "Simulator", "Replay", "Architecture", "Use it"])
    assert.ok(!header.includes(`"${label}"`), label);
  assert.doesNotMatch(dashJs, /"Dashboard", null/);
});

test("signed out, the app header has the logo to the site, Docs, Sign in and Create account", () => {
  const header = /function appHeader\(\): HTMLElement \{[\s\S]*?\n\}\n/.exec(dashJs)?.[0] ?? "";
  assert.match(header, /href: signedIn \? "\/dashboard" : SITE_URL/);
  assert.match(header, /\$\{SITE_URL\}api-docs\.html[^]*?"Docs"/);
  assert.ok(!header.includes("Back to site"), "the logo already goes to the site");
  assert.match(header, /href: "\/sign-in" \}, "Sign in"/);
  assert.match(header, /"Create account"/);
});

test("signed in, the app header has the switcher, the section links and an account menu", () => {
  for (const label of ["Overview", "Rules", "Keys", "Lists", "Audit log", "Members", "Account"])
    assert.ok(dashJs.includes(`["${label}",`), label);
  assert.match(dashJs, /aria-label": "Switch project"/);
  assert.match(dashJs, /h\(\s*"details",\s*\{ class: "user-menu" \}/);
  assert.match(dashJs, /button\("Sign out"/);
});

test("the dashboard links back to the site and to the API docs page on the site", () => {
  assert.match(dashJs, /href: signedIn \? "\/dashboard" : SITE_URL/);
  assert.match(dashJs, /\$\{SITE_URL\}api-docs\.html/);
  assert.match(dashJs, /const SITE_URL = "https:\/\/gatekeeper\.riddhichavan\.com\/"/);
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
