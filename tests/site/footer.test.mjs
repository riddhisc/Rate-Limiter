import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

const SITE = new URL("../../site/", import.meta.url);
const pages = readdirSync(SITE).filter((name) => name.endsWith(".html"));
const footerOf = (name) =>
  /<footer>[\s\S]*?<\/footer>/.exec(readFileSync(new URL(name, SITE), "utf8"))?.[0] ?? "";

test("every page has the same footer, with one link to every other page", () => {
  const first = footerOf(pages[0]);
  assert.ok(first.length > 0);
  for (const name of pages) {
    const footer = footerOf(name);
    assert.equal(footer, first, `${name}: the footer differs from the others`);
    for (const target of pages.filter((page) => page !== "index.html"))
      assert.ok(footer.includes(`href="${target}"`), `${name}: no ${target} in the footer`);
  }
});

test("the footer links to the demo workspace, sign in and create account on the app", () => {
  const footer = footerOf("index.html");
  for (const path of ["/demo", "/sign-in", "/sign-up"])
    assert.match(footer, new RegExp(`data-app="${path}" href="https://[^"]+${path}"`));
});

test("the footer is in columns, with headings that are not page headings", () => {
  const footer = footerOf("live.html");
  for (const title of ["Try it", "Build with it", "The app", "Project"])
    assert.ok(footer.includes(`<p class="foot-title">${title}</p>`), title);
  assert.doesNotMatch(footer, /<h[1-6]/);
});

test("no page ends with a Next card, since the footer and the menu link everywhere", () => {
  for (const name of pages) {
    const html = readFileSync(new URL(name, SITE), "utf8");
    assert.ok(!html.includes("nextlink"), `${name}: still has a Next card`);
    assert.ok(!html.includes("nextwrap"), `${name}: still has a Next card wrapper`);
  }
  const css = readFileSync(new URL("assets/style.css", SITE), "utf8");
  assert.ok(!css.includes(".nextlink"), "the Next card styles are left over");
});

test("the footer keeps the real dashboard link and the wake-up warning", () => {
  const text = footerOf("index.html").replace(/\s+/g, " ");
  assert.match(text, /Open the real dashboard/);
  assert.match(text, /about a minute to wake up/);
  assert.match(text, /sign-up emails only reach the owner until a domain is verified/);
});

test("the footer has its own colours for the light and dark themes", () => {
  const css = readFileSync(new URL("assets/style.css", SITE), "utf8");
  assert.match(css, /:root \{\s*--foot-bg: #[0-9a-f]{6};/);
  assert.match(css, /:root\[data-theme="dark"\] \{\s*--foot-bg: #[0-9a-f]{6};/);
  assert.match(css, /footer \{\s*background: var\(--foot-bg\);/);
});

test("there is no Back to top text link: only the small round button, which stays above the footer", () => {
  for (const name of pages) {
    const html = readFileSync(new URL(name, SITE), "utf8");
    assert.ok(!html.includes("toTopLink"), `${name}: the Back to top text link is back`);
    assert.ok(!html.includes("to-top-bar"), `${name}: the Back to top bar is back`);
    assert.equal(html.split('id="totop"').length, 2, `${name}: exactly one Back to top button`);
  }
  const css = readFileSync(new URL("assets/style.css", SITE), "utf8");
  assert.match(css, /bottom: calc\(16px \+ var\(--lift, 0px\)\)/);
  const js = readFileSync(new URL("assets/site.js", SITE), "utf8");
  assert.match(js, /setProperty\("--lift"/);
  assert.ok(!js.includes("toTopLink"));
});
