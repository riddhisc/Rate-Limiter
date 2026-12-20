import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const script = readFileSync(new URL("../../site/assets/warmup.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../../site/assets/style.css", import.meta.url), "utf8");

test("chips start hidden and are shown only through chipView", () => {
  assert.match(script, /chip\.hidden = true/);
  assert.match(script, /entry\.chip\.hidden = !chip\.visible/);
});

test("the chips box stays a polite live region and uses no innerHTML-style sink", () => {
  assert.match(script, /setAttribute\("role", "status"\)/);
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test("a hidden chip really takes no room, and on phones a chip is a dot so the header never overflows", () => {
  assert.match(css, /\.chip\[hidden\]\s*\{\s*display:\s*none;/);
  assert.match(css, /@media \(max-width: 900px\)\s*\{[^}]*?\.chip-text\s*\{\s*display:\s*none;/);
});
