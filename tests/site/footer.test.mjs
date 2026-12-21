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

test("Back to top is a bar above the footer, not part of it", () => {
  for (const name of pages) {
    const html = readFileSync(new URL(name, SITE), "utf8");
    assert.equal(html.split('id="toTopLink"').length, 2, `${name}: exactly one Back to top link`);
    assert.ok(!footerOf(name).includes("toTopLink"), `${name}: Back to top is inside the footer`);
    assert.ok(
      html.indexOf('id="toTopLink"') < html.indexOf("<footer>"),
      `${name}: Back to top must come before the footer`,
    );
  }
});
