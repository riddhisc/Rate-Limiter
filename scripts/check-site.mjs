#!/usr/bin/env node
// Checks the static site (site/*.html) without a browser. Run by `pnpm lint`.
//   - every page has the Dashboard link in the top navigation and in the footer;
//   - every relative link, script, stylesheet and image in a page points at a file that exists
//     (screenshots under site/assets/dashboard/ are the one exception: that page shows a
//     placeholder until the file is added);
//   - the dashboard page has no form, password field, inline script or call to another site's API.
// It prints what is wrong and exits 1; it never rewrites anything.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(import.meta.url), "..", "..");
const siteDir = join(root, "site");
const pages = readdirSync(siteDir).filter((f) => f.endsWith(".html"));
const problems = [];

// The one content security policy every page carries (a meta tag: GitHub Pages cannot send headers).
// connect-src lists exactly the API and the dashboard origins (the new domain and the old address for the
// rollback window); there is no 'self' because no page fetches its own files.
const API_ORIGIN = "https://gatekeeper-api-f0xw.onrender.com";
// The dashboard is served from its own domain. The old onrender.com address stays in connect-src
// only for the rollback window (docs/runbooks/custom-domain.md); no page or script may use it.
const DASHBOARD_ORIGIN = "https://gatekeeper-app.riddhichavan.com";
const OLD_DASHBOARD_ORIGIN = "https://gatekeeper-dashboard.onrender.com";
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'inline-speculation-rules'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self'",
  `connect-src ${API_ORIGIN} ${DASHBOARD_ORIGIN} ${OLD_DASHBOARD_ORIGIN}`,
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

for (const page of pages) {
  const html = readFileSync(join(siteDir, page), "utf8");
  const nav = /<nav class="links"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
  const foot = /<nav class="foot-links"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
  if (!nav.includes('href="dashboard.html"'))
    problems.push(`${page}: no Dashboard link in the top navigation`);
  if (nav.includes("onrender.com"))
    problems.push(`${page}: the top navigation must not link to an onrender.com address`);
  if (!nav.includes('href="api-docs.html"'))
    problems.push(`${page}: no API docs link in the top navigation`);
  if (!foot.includes('href="dashboard.html"'))
    problems.push(`${page}: no Dashboard link in the footer`);

  const meta = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html);
  if (meta === null) problems.push(`${page}: no Content-Security-Policy meta tag`);
  else if (meta[1] !== CSP)
    problems.push(`${page}: the Content-Security-Policy differs from scripts/check-site.mjs`);
  if (
    html
      .replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/, "")
      .includes(OLD_DASHBOARD_ORIGIN)
  )
    problems.push(`${page}: links to the old dashboard address; use ${DASHBOARD_ORIGIN}`);
  if (/\sstyle="/.test(html))
    problems.push(`${page}: inline style attribute (blocked by the policy)`);
  if (/\son[a-z]+="/i.test(html))
    problems.push(`${page}: inline event handler (blocked by the policy)`);
  const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]);
  for (const attrs of scripts)
    if (!/\bsrc="/.test(attrs) && !/type="speculationrules"/.test(attrs))
      problems.push(`${page}: inline script (blocked by the policy)`);
  if (!html.includes('src="assets/warmup.js')) problems.push(`${page}: warmup.js is not included`);

  for (const m of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    const ref = m[1];
    if (/^(https?:|mailto:|data:|#|\/\/)/.test(ref)) continue;
    const path = ref.split(/[?#]/)[0];
    if (path === "" || path === "./") continue;
    if (path.startsWith("assets/dashboard/")) continue;
    if (!existsSync(join(siteDir, path)))
      problems.push(`${page}: "${ref}" does not exist in site/`);
  }
}

for (const file of readdirSync(join(siteDir, "assets")).filter((f) => f.endsWith(".js"))) {
  const code = readFileSync(join(siteDir, "assets", file), "utf8");
  if (/\.(?:innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write/.test(code))
    problems.push(`assets/${file}: writes HTML from a string; build elements with the DOM instead`);
  if (/style\s*=\s*["'\\]/.test(code) || /setAttribute\(\s*["']style/.test(code))
    problems.push(`assets/${file}: sets an inline style attribute (blocked by the policy)`);
  if (code.includes(OLD_DASHBOARD_ORIGIN))
    problems.push(`assets/${file}: uses the old dashboard address; use ${DASHBOARD_ORIGIN}`);
  for (const m of code.matchAll(/https:\/\/[a-z0-9.-]+\.onrender\.com/g))
    if (m[0] !== API_ORIGIN)
      problems.push(`assets/${file}: talks to ${m[0]}, which the policy does not allow`);
}

// Only the two public demo keys may appear in site code: never a live key.
const PUBLIC_KEYS = [
  "gk_test_demo0001_oQj7AM0Z9OIt6BgcnRE1uTUYWhmf2SCd",
  "gk_test_replay01_pN7LxAyOcCd3X74cjDdr5QEHUtgUr3A-",
];
for (const file of readdirSync(join(siteDir, "assets")).filter((f) => f.endsWith(".js"))) {
  const code = readFileSync(join(siteDir, "assets", file), "utf8");
  for (const m of code.matchAll(/gk_(?:live|test)_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}/g))
    if (!PUBLIC_KEYS.includes(m[0]))
      problems.push(`assets/${file}: contains an API key that is not one of the public demo keys`);
}
try {
  const snap = JSON.parse(readFileSync(join(siteDir, "assets/openapi.json"), "utf8"));
  if (typeof snap.openapi !== "string" || Object.keys(snap.paths ?? {}).length === 0)
    problems.push("assets/openapi.json is not an OpenAPI document");
} catch {
  problems.push(
    "assets/openapi.json is missing or not JSON (node scripts/gen-openapi-snapshot.mjs)",
  );
}

const dash = readFileSync(join(siteDir, "dashboard.html"), "utf8");
if (/<form\b|type="password"|<input\b/i.test(dash))
  problems.push("dashboard.html must not contain a form or an input: it is a static page");
if (
  /<script(?![^>]*\bsrc=)[^>]*>/i.test(
    dash.replace(/<script type="speculationrules">[\s\S]*?<\/script>/, ""),
  )
)
  problems.push("dashboard.html has an inline script");
const dashJs = readFileSync(join(siteDir, "assets/dashboard.js"), "utf8");
if (/fetch\(|XMLHttpRequest|WebSocket|sendBeacon/.test(dashJs))
  problems.push("assets/dashboard.js must not make network calls");
const slots = [...dash.matchAll(/assets\/dashboard\/([\w.-]+\.png)/g)].map((m) => m[1]);
if (new Set(slots).size !== 6)
  problems.push(
    `dashboard.html should have 6 distinct screenshot slots, found ${new Set(slots).size}`,
  );

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`site ok (${String(pages.length)} pages)`);
