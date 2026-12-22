// Small helpers that build elements. Text always goes in as text nodes, never as markup.
import { ApiError } from "./api.js";

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === false || value === null || value === undefined) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key in el) el[key] = value;
    else el.setAttribute(key, String(value));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(typeof kid === "object" ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export const link = (href, text) => h("a", { href }, text);

export const button = (text, onclick, cls = "") =>
  h("button", { type: "button", class: cls, onclick }, text);

export const when = (ms) => new Date(ms).toLocaleString();

export function notice(kind, content) {
  return h(
    "div",
    { class: `notice ${kind}`, role: kind === "error" ? "alert" : "status" },
    content,
  );
}

export function errorNotice(error) {
  if (!(error instanceof ApiError))
    return notice("error", error instanceof Error ? error.message : "Something went wrong");
  const parts = [error.message];
  if (error.issues.length > 0)
    parts.push(
      h(
        "ul",
        {},
        error.issues.map((i) => h("li", {}, `${i.path === "" ? "request" : i.path}: ${i.message}`)),
      ),
    );
  return notice("error", parts);
}

/** Runs an action, showing its error (or a success note) in `slot`. */
export async function attempt(slot, action, success) {
  slot.replaceChildren();
  try {
    const result = await action();
    if (success) slot.append(notice("ok", success));
    return result;
  } catch (error) {
    slot.append(errorNotice(error));
    return undefined;
  }
}

/** A password box with a Show/Hide button, so a typo can be seen and fixed. */
function withReveal(input) {
  const toggle = h("button", { type: "button", class: "reveal", "aria-pressed": "false" }, "Show");
  toggle.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    toggle.textContent = show ? "Hide" : "Show";
    toggle.setAttribute("aria-pressed", show ? "true" : "false");
  });
  return h("div", { class: "pw" }, input, toggle);
}

export function field(label, input, hint) {
  return h(
    "div",
    {},
    h("label", {}, label, hint ? h("span", { class: "hint" }, ` ${hint}`) : null),
    input.type === "password" ? withReveal(input) : input,
  );
}

export const external = (href, text) => h("a", { href, target: "_blank", rel: "noopener" }, text);

/** "47 minutes", "3 minutes", "under a minute": how long a guest session has left. */
export function timeLeft(expiresAt) {
  const minutes = Math.ceil((expiresAt - Date.now()) / 60000);
  if (minutes <= 0) return "ended";
  if (minutes === 1) return "under a minute left";
  return `${String(minutes)} minutes left`;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** A small icon built with DOM calls (no markup parsing). */
export function icon(className, paths, fill) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", fill ?? "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

export function setTheme(next) {
  document.documentElement.setAttribute("data-theme", next);
  try {
    localStorage.setItem("gk-theme", next);
  } catch {
    /* storage is blocked: the choice lasts until the page closes */
  }
}

export function crumbs(...items) {
  return h(
    "div",
    { class: "crumbs" },
    items.flatMap((item, i) => [i > 0 ? " / " : null, item]),
  );
}

export function table(headers, rows, emptyText) {
  if (rows.length === 0) return h("p", { class: "empty" }, emptyText);
  return h(
    "table",
    {},
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        headers.map((x) => h("th", {}, x)),
      ),
    ),
    h(
      "tbody",
      {},
      rows.map((cells) =>
        h(
          "tr",
          {},
          cells.map((c) => h("td", {}, c)),
        ),
      ),
    ),
  );
}

export const slugify = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

export const minutesText = (minutes) =>
  minutes === 60
    ? "one hour"
    : minutes % 60 === 0
      ? `${String(minutes / 60)} hours`
      : `${String(minutes)} minutes`;
