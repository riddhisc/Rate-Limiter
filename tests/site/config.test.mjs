// One config file for the site's addresses (site/assets/config.js). These tests keep the pages, the
// scripts and the header's Sign in and Create account links in step with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { API_ORIGIN, APP_ORIGIN, OLD_APP_ORIGIN } from "../../site/assets/config.js";
import { applyConfig, connectSrc, withoutManaged } from "../../scripts/site-config.mjs";

const siteDir = fileURLToPath(new URL("../../site/", import.meta.url));
const pages = readdirSync(siteDir).filter((f) => f.endsWith(".html"));
const config = { API_ORIGIN, APP_ORIGIN, OLD_APP_ORIGIN };
const read = (name) => readFileSync(join(siteDir, name), "utf8");

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** Escapes a literal for use inside a regular expression. */
const esc = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("every page matches the config exactly: rewriting it from the config changes nothing", () => {
  assert.equal(pages.length, 9);
  for (const page of pages) assert.equal(applyConfig(read(page), config), read(page), page);
});

test("the rewrite really follows the config (a changed address is carried into every marked place)", () => {
  const moved = {
    API_ORIGIN: "https://api.example.org",
    APP_ORIGIN: "https://app.example.org",
    OLD_APP_ORIGIN: null,
  };
  for (const page of pages) {
    const out = applyConfig(read(page), moved);
    assert.ok(out.includes("connect-src https://api.example.org https://app.example.org;"), page);
    assert.ok(out.includes('href="https://app.example.org/sign-in"'), page);
    assert.ok(out.includes('href="https://app.example.org/sign-up"'), page);
    const rest = withoutManaged(out);
    for (const origin of [API_ORIGIN, APP_ORIGIN, OLD_APP_ORIGIN])
      assert.ok(!rest.includes(origin), `${page}: ${origin} left behind`);
  }
  assert.equal(
    connectSrc({ API_ORIGIN: "a", APP_ORIGIN: "b", OLD_APP_ORIGIN: null }),
    "connect-src a b",
  );
});

test("no page types an address in by hand (only marked links and text carry one)", () => {
  for (const page of pages) {
    const rest = withoutManaged(read(page));
    for (const origin of [API_ORIGIN, APP_ORIGIN, OLD_APP_ORIGIN])
      assert.ok(!rest.includes(origin), `${page}: ${origin}`);
  }
});

test("every page has Sign in and Create account in the header, before the theme toggle, and in the mobile menu", () => {
  for (const page of pages) {
    const html = read(page);
    const actions = /<div class="nav-actions">[\s\S]*?<\/header>/.exec(html)?.[0] ?? "";
    const signIn = actions.indexOf('data-app="/sign-in"');
    const create = actions.indexOf('data-app="/sign-up"');
    const theme = actions.indexOf('id="themeBtn"');
    assert.ok(signIn >= 0 && create > signIn && theme > create, `${page}: header actions order`);
    assert.match(actions, new RegExp(`href="${esc(APP_ORIGIN)}/sign-in"[^>]*>Sign in</a`), page);
    assert.match(
      actions,
      /class="btn primary small nav-create"/,
      `${page}: Create account is a button`,
    );
    const menu = /<nav class="links"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
    assert.equal((menu.match(/class="nav-mobile"/g) ?? []).length, 2, `${page}: mobile menu links`);
    assert.ok(!html.includes('href="live.html" data-app'), page);
  }
});

test("the account links are plain links: no password field and no inline script anywhere under site/", () => {
  for (const path of walk(siteDir)) {
    if (!/\.(html|js)$/.test(path)) continue;
    const text = readFileSync(path, "utf8");
    assert.doesNotMatch(
      text,
      /type\s*=\s*["']password|autocomplete\s*=\s*["'](?:current|new)-password/,
      path,
    );
    if (path.endsWith(".html")) {
      for (const m of text.matchAll(/<script\b([^>]*)>/gi))
        assert.ok(
          /\bsrc="/.test(m[1]) || /type="speculationrules"/.test(m[1]),
          `${path}: inline script`,
        );
    }
  }
});

test("the dashboard page's two main buttons are the demo workspace and sign in", () => {
  const html = read("dashboard.html");
  assert.match(
    html,
    new RegExp(`href="${esc(APP_ORIGIN)}/demo"[\\s\\S]{0,120}Open the demo workspace`),
  );
  assert.match(html, new RegExp(`href="${esc(APP_ORIGIN)}/sign-in"[\\s\\S]{0,120}>Sign in</a`));
});

test("no script types an address in: they import it from config.js", () => {
  for (const file of readdirSync(join(siteDir, "assets")).filter((f) => f.endsWith(".js"))) {
    if (file === "config.js") continue;
    const code = read(`assets/${file}`);
    for (const origin of [API_ORIGIN, APP_ORIGIN, OLD_APP_ORIGIN])
      assert.ok(!code.includes(origin), `${file}: ${origin}`);
    for (const m of code.matchAll(/https:\/\/[^\s"'`)\\]+/g)) {
      let host = "";
      try {
        host = new URL(m[0]).hostname;
      } catch {
        continue;
      }
      assert.ok(
        !host.endsWith(".onrender.com") && !host.endsWith(".riddhichavan.com"),
        `${file}: ${m[0]}`,
      );
    }
  }
  for (const file of [
    "live.js",
    "live-status.js",
    "replay.js",
    "api-docs-core.js",
    "warmup-core.js",
  ])
    assert.match(read(`assets/${file}`), /from "\.\/config\.js"/, file);
});

test("the live demo script is loaded as a module, because it imports the API address", () => {
  assert.match(read("live.html"), /<script type="module" src="assets\/live\.js/);
});

test("the status chip for the app reads App, not Dashboard", () => {
  const code = read("assets/warmup-core.js");
  assert.match(code, /name: "App"/);
  assert.doesNotMatch(code, /name: "Dashboard"/);
});
