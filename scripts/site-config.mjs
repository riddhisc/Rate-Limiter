#!/usr/bin/env node
// Keeps every page of the static site in step with site/assets/config.js, the one place the site's
// addresses live. A page cannot import anything into its content security policy tag or its links,
// so this script rewrites four marked things from the config:
//   - the connect-src directive of the Content-Security-Policy meta tag;
//   - href of an <a> tag marked data-app="/path"  (the app origin plus the path);
//   - href of an <a> tag marked data-api="/path"  (the API origin plus the path);
//   - the text of <span data-origin="app|api">...</span>  (an origin shown in prose or code samples).
// Run it with no argument to rewrite the pages, or with --check to only report (pnpm lint does).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(fileURLToPath(import.meta.url), "..", "..");
const siteDir = join(root, "site");

export async function loadConfig() {
  return import(pathToFileURL(join(siteDir, "assets", "config.js")).href);
}

/** The connect-src directive: exactly the API and the app origins (plus the old app while it lasts). */
export function connectSrc(config) {
  return ["connect-src", config.API_ORIGIN, config.APP_ORIGIN, config.OLD_APP_ORIGIN]
    .filter((part) => typeof part === "string" && part !== "")
    .join(" ");
}

/** Returns the page with every marked address set from the config. */
export function applyConfig(html, config) {
  return html
    .replace(/connect-src [^;"]*/, connectSrc(config))
    .replace(/<a\b[^>]*\bdata-(app|api)="([^"]*)"[^>]*>/g, (tag, kind, path) =>
      tag.replace(
        /\bhref="[^"]*"/,
        `href="${kind === "app" ? config.APP_ORIGIN : config.API_ORIGIN}${path}"`,
      ),
    )
    .replace(
      /(<span data-origin="(app|api)">)[^<]*(<\/span>)/g,
      (_all, open, kind, close) =>
        `${open}${kind === "app" ? config.APP_ORIGIN : config.API_ORIGIN}${close}`,
    );
}

/** The page with everything the config owns taken out, to find an address typed in by hand. */
export function withoutManaged(html) {
  return html
    .replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/, "")
    .replace(/<a\b[^>]*\bdata-(?:app|api)="[^"]*"[^>]*>/g, "")
    .replace(/<span data-origin="(?:app|api)">[^<]*<\/span>/g, "");
}

export function pagesIn(dir = siteDir) {
  return readdirSync(dir).filter((f) => f.endsWith(".html"));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = await loadConfig();
  const check = process.argv.includes("--check");
  const stale = [];
  for (const page of pagesIn()) {
    const file = join(siteDir, page);
    const html = readFileSync(file, "utf8");
    const next = applyConfig(html, config);
    if (next === html) continue;
    stale.push(page);
    if (!check) writeFileSync(file, next);
  }
  if (check && stale.length > 0) {
    console.error(
      `out of step with site/assets/config.js: ${stale.join(", ")}\nrun: node scripts/site-config.mjs`,
    );
    process.exit(1);
  }
  console.log(
    check ? "site pages match config.js" : `rewrote ${String(stale.length)} page(s) from config.js`,
  );
}
