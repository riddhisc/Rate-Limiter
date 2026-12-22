// The dashboard's entry file. The screens live in /app/*.js and load as ES modules: some are written
// in public/app/, the others are compiled from TypeScript in web/src/ at build time. Every piece of
// text is set through text nodes and never parsed as markup, so values from the server cannot inject
// HTML.
import { routeKind } from "/paths.js";
import { go, router } from "./app/router.js";

// A click on a link to one of the screens stays in the page; anything else (the site, /api, a new tab) is left to the browser.
document.addEventListener("click", (event) => {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target instanceof Element ? event.target.closest("a") : null;
  if (anchor === null || anchor.target !== "" || anchor.hasAttribute("download")) return;
  if (anchor.getAttribute("href")?.startsWith("#") === true) return; // "Skip to content" stays on the page
  const url = new URL(anchor.href, location.href);
  if (url.origin !== location.origin || routeKind(url.pathname) === null) return;
  event.preventDefault();
  go(url.pathname + url.search);
});

window.addEventListener("popstate", () => void router());
window.addEventListener("hashchange", () => void router()); // an old #/ link opened inside the loaded page
void router();
