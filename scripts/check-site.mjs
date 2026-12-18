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

for (const page of pages) {
  const html = readFileSync(join(siteDir, page), "utf8");
  const nav = /<nav class="links"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
  const foot = /<nav class="foot-links"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
  if (!nav.includes('href="dashboard.html"'))
    problems.push(`${page}: no Dashboard link in the top navigation`);
  if (!foot.includes('href="dashboard.html"'))
    problems.push(`${page}: no Dashboard link in the footer`);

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
