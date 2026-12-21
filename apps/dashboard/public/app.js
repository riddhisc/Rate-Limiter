// The dashboard screens. Plain browser JavaScript with no build step: every piece of text is set
// through text nodes and never parsed as markup, so values from the server cannot inject HTML.
import {
  legacyHashToPath,
  projectPath,
  routeKind,
  safeReturnTo,
  signInPath,
  tokenFromHash,
} from "/paths.js";

const root = document.getElementById("app");
const state = {
  user: null,
  orgs: [],
  projects: [],
  roles: new Map(),
  mfaEnabled: false,
  guestEnded: false,
};
let moveFocus = false; // after moving to another screen, keyboard and screen-reader focus goes to the page body
let guestTimer = null;
const SITE_URL = "https://gatekeeper.riddhichavan.com/";
const API_URL = "https://gatekeeper-api-f0xw.onrender.com";

/** Opens a screen without reloading the page: History API paths, not #/ routes. */
function go(path, { replace = false } = {}) {
  moveFocus = true;
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  void router();
}

/** What a visitor reads when the server refuses a write because of where it came from. No configuration is shown. */
const NOT_VERIFIED_MESSAGE = `This request could not be verified. Reload the page, or start from ${SITE_URL.replace(/\/$/, "")}.`;

class ApiError extends Error {
  constructor(status, body) {
    super(
      body?.error?.code === "request_not_verified"
        ? NOT_VERIFIED_MESSAGE
        : (body?.error?.message ?? `Request failed (${String(status)})`),
    );
    this.status = status;
    this.code = body?.error?.code ?? "error";
    this.issues = body?.error?.issues ?? [];
    this.currentVersion = body?.error?.currentVersion;
  }
}

async function api(method, path, body, headers = {}, { quiet = false } = {}) {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text === "" ? null : JSON.parse(text);
  if (!res.ok) {
    if (
      res.status === 401 &&
      !quiet &&
      !path.startsWith("/api/auth/") &&
      !path.startsWith("/api/demo/")
    ) {
      const wasGuest = state.user?.guest !== undefined;
      state.user = null;
      state.guestEnded = wasGuest;
      if (routeKind(location.pathname) === "app")
        go(wasGuest ? "/demo" : signInPath(location.pathname), { replace: true });
    }
    throw new ApiError(res.status, data);
  }
  return data;
}

function h(tag, props = {}, ...kids) {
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

const link = (href, text) => h("a", { href }, text);
const button = (text, onclick, cls = "") =>
  h("button", { type: "button", class: cls, onclick }, text);
const when = (ms) => new Date(ms).toLocaleString();

function notice(kind, content) {
  return h(
    "div",
    { class: `notice ${kind}`, role: kind === "error" ? "alert" : "status" },
    content,
  );
}

function errorNotice(error) {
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
async function attempt(slot, action, success) {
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

function field(label, input, hint) {
  return h(
    "div",
    {},
    h("label", {}, label, hint ? h("span", { class: "hint" }, ` ${hint}`) : null),
    input.type === "password" ? withReveal(input) : input,
  );
}

const external = (href, text) => h("a", { href, target: "_blank", rel: "noopener" }, text);

/** "47 minutes", "3 minutes", "under a minute": how long a guest session has left. */
function timeLeft(expiresAt) {
  const minutes = Math.ceil((expiresAt - Date.now()) / 60000);
  if (minutes <= 0) return "ended";
  if (minutes === 1) return "under a minute left";
  return `${String(minutes)} minutes left`;
}

/** The banner every guest screen carries, with a live countdown and the way to a real account. */
function guestBanner() {
  if (!state.user?.guest) return null;
  const left = h("b", {}, timeLeft(state.user.guest.expiresAt));
  guestTimer = setInterval(() => {
    left.textContent = timeLeft(state.user?.guest?.expiresAt ?? 0);
  }, 15000);
  return h(
    "div",
    { class: "guest-banner", role: "status" },
    h("span", {}, h("b", {}, "Guest session: "), "data is deleted after one hour. "),
    left,
    h("span", { class: "grow" }),
    button("Create a free account", async () => {
      await api("POST", "/api/auth/logout").catch(() => undefined);
      state.user = null;
      state.roles.clear();
      go("/sign-up");
    }),
  );
}

const SVG_NS = "http://www.w3.org/2000/svg";
/** A small icon built with DOM calls (no markup parsing). */
function icon(className, paths, fill) {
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

function setTheme(next) {
  document.documentElement.setAttribute("data-theme", next);
  try {
    localStorage.setItem("gk-theme", next);
  } catch {
    /* storage is blocked: the choice lasts until the page closes */
  }
}

// ---- the app header -------------------------------------------------------------------------
/** Where the person is: which organization and project the address names, and which screen. */
function where(pathname = location.pathname) {
  const parts = pathname.split("/").filter(Boolean);
  const org = parts[0] === "orgs" ? (parts[1] ?? "") : "";
  const project = org !== "" && parts[2] === "projects" ? (parts[3] ?? "") : "";
  const section = project !== "" ? (parts[4] ?? "") : (parts[2] ?? "");
  return { org, project, section };
}

/** Every project of every organization the person belongs to, for the switcher. */
async function loadProjects() {
  const lists = await Promise.all(
    state.orgs.slice(0, 10).map(async (org) => {
      try {
        const { projects } = await api("GET", `/api/orgs/${org.id}/projects`);
        return projects.map((p) => ({ orgId: org.id, orgName: org.name, id: p.id, name: p.name }));
      } catch {
        return []; // an organization the person cannot list projects for simply adds none
      }
    }),
  );
  state.projects = lists.flat();
}

const REMEMBER_KEY = "gk-project";
/** The project the header's links point at: the one in the address, else the last one used, else the first. */
function currentProject() {
  const here = where();
  let pick = state.projects.find((p) => p.orgId === here.org && p.id === here.project);
  if (pick === undefined) {
    let saved = "";
    try {
      saved = localStorage.getItem(REMEMBER_KEY) ?? "";
    } catch {
      /* storage is blocked: fall back to the first project */
    }
    pick = state.projects.find((p) => `${p.orgId}/${p.id}` === saved) ?? state.projects[0];
  } else {
    try {
      localStorage.setItem(REMEMBER_KEY, `${pick.orgId}/${pick.id}`);
    } catch {
      /* storage is blocked: the choice lasts until the page closes */
    }
  }
  return pick;
}

/** The section links of the signed-in header: label, address and the screen name used for the current-page mark. */
function sectionLinks() {
  const pick = currentProject();
  const org = pick?.orgId ?? state.orgs[0]?.id;
  const guest = state.user.guest !== undefined;
  const items = [
    ["Overview", pick === undefined ? "/dashboard" : projectPath(pick.orgId, pick.id)],
  ];
  if (pick !== undefined) {
    items.push(
      ["Rules", projectPath(pick.orgId, pick.id, "rules")],
      ["Keys", projectPath(pick.orgId, pick.id, "keys")],
      ["Lists", projectPath(pick.orgId, pick.id, "lists")],
    );
  }
  if (org !== undefined) {
    items.push(["Audit log", `/orgs/${org}/audit`]);
    if (!guest) items.push(["Members", `/orgs/${org}/members`]);
  }
  if (!guest) items.push(["Account", "/account/security"]);
  return items;
}

function switcher() {
  if (state.projects.length === 0) return null;
  const pick = currentProject();
  const select = h("select", { id: "projectSwitch", "aria-label": "Switch project" });
  const orgs = new Map();
  for (const p of state.projects) {
    if (!orgs.has(p.orgId)) orgs.set(p.orgId, []);
    orgs.get(p.orgId).push(p);
  }
  for (const [orgId, list] of orgs) {
    select.append(
      h(
        "optgroup",
        { label: list[0].orgName },
        list.map((p) => {
          const option = h("option", { value: `${orgId}/${p.id}` }, p.name);
          option.selected = p === pick;
          return option;
        }),
      ),
    );
  }
  select.addEventListener("change", () => {
    const [orgId, projectId] = select.value.split("/");
    const section = where().project === "" ? "" : where().section;
    go(projectPath(orgId, projectId, ["rules", "keys", "lists"].includes(section) ? section : ""));
  });
  return h("div", { class: "switcher" }, select);
}

/** The account menu: who is signed in, account security and sign out. A plain details element, so it works from the keyboard. */
function userMenu() {
  const guest = state.user.guest !== undefined;
  const label = guest ? "Guest" : state.user.email;
  const menu = h(
    "details",
    { class: "user-menu" },
    h(
      "summary",
      { "aria-label": `Account menu for ${label}` },
      h("span", { class: "user-initial", "aria-hidden": "true" }, label.slice(0, 1).toUpperCase()),
      h("span", { class: "user-label" }, label),
    ),
    h(
      "div",
      { class: "menu-panel" },
      guest ? null : link("/account/security", "Account security"),
      button("Sign out", async () => {
        await api("POST", "/api/auth/logout").catch(() => undefined);
        state.user = null;
        state.roles.clear();
        state.projects = [];
        go("/");
      }),
    ),
  );
  const close = () => {
    menu.open = false;
  };
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menu.open) {
      close();
      menu.querySelector("summary")?.focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (menu.open && event.target instanceof Node && !menu.contains(event.target)) close();
  });
  return menu;
}

function appHeader() {
  const header = h("header", { class: "top app-bar" });
  const signedIn = state.user !== null;
  const logo = h("span", { class: "logo" });
  const shield = icon("", ["M12 3l7 2.6v5.4c0 4.4-3 7.7-7 9-4-1.3-7-4.6-7-9V5.6z"]);
  shield.setAttribute("stroke", "#fff");
  logo.append(shield);
  const links = h("nav", { class: "links", id: "navLinks", "aria-label": "Main" });
  if (signedIn) {
    const here = location.pathname;
    links.append(switcher());
    for (const [label, href] of sectionLinks()) {
      const current = href === here || (here === "/dashboard" && label === "Overview");
      links.append(h("a", { href, ...(current ? { "aria-current": "page" } : {}) }, label));
    }
  } else {
    links.append(
      h("a", { href: `${SITE_URL}api-docs.html` }, "Docs"),
      // On a narrow screen the right-hand buttons fold into this menu.
      h("a", { class: "narrow-only", href: "/sign-up" }, "Create account"),
    );
  }
  const themeBtn = h(
    "button",
    {
      class: "icon-btn",
      type: "button",
      "aria-label": "Switch between light and dark mode",
      title: "Switch light or dark",
    },
    icon("i-moon", ["M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"]),
    icon("i-sun", [
      "M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4",
      "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z",
    ]),
  );
  themeBtn.addEventListener("click", () => {
    setTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
  });
  const menuBtn = h(
    "button",
    {
      class: "icon-btn menu-btn",
      type: "button",
      "aria-label": "Menu",
      "aria-expanded": "false",
      "aria-controls": "navLinks",
    },
    icon("", ["M4 7h16M4 12h16M4 17h16"]),
  );
  menuBtn.addEventListener("click", () => {
    const open = header.classList.toggle("open");
    menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
  });
  header.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && header.classList.contains("open")) {
      header.classList.remove("open");
      menuBtn.setAttribute("aria-expanded", "false");
      menuBtn.focus();
    }
  });
  header.append(
    h(
      "div",
      { class: "bar" },
      h(
        "a",
        {
          class: "brand",
          href: signedIn ? "/dashboard" : SITE_URL,
          "aria-label": signedIn ? "Gatekeeper dashboard" : "Gatekeeper, back to the site",
        },
        logo,
        h("span", { class: "brand-name" }, "Gatekeeper"),
      ),
      links,
      h(
        "div",
        { class: "actions" },
        signedIn
          ? userMenu()
          : [
              h("a", { class: "sign-in-link", href: "/sign-in" }, "Sign in"),
              h("a", { class: "btn-link wide-only", href: "/sign-up" }, "Create account"),
            ],
        themeBtn,
        menuBtn,
      ),
    ),
  );
  return header;
}

function mount(...nodes) {
  if (guestTimer !== null) clearInterval(guestTimer);
  guestTimer = null;
  const header = appHeader();
  // replaceChildren turns a null into the text "null", so leave out the banner when there is none.
  const screen = [
    h("a", { class: "skip", href: "#main" }, "Skip to content"),
    header,
    guestBanner(),
    h("main", { id: "main", tabindex: "-1" }, state.user ? [verifyBanner(), nodes] : nodes),
  ];
  root.replaceChildren(...screen.filter((node) => node !== null));
  if (moveFocus) {
    moveFocus = false;
    document.getElementById("main")?.focus({ preventScroll: true });
  }
}

/** Shown to a signed-in user whose email address is not confirmed yet. */
function verifyBanner() {
  if (!state.user || state.user.emailVerified || state.user.guest) return null;
  const slot = h("span");
  return h(
    "div",
    { class: "notice warn", role: "status" },
    `Confirm your email address: we sent a link to ${state.user.email}. `,
    button("Send it again", async () => {
      slot.replaceChildren();
      try {
        await api("POST", "/api/auth/resend-verification", {});
        slot.append(" Sent, if it was not confirmed already.");
      } catch (error) {
        slot.append(` ${error instanceof Error ? error.message : "Could not send"}`);
      }
    }),
    slot,
  );
}

function crumbs(...items) {
  return h(
    "div",
    { class: "crumbs" },
    items.flatMap((item, i) => [i > 0 ? " / " : null, item]),
  );
}

function table(headers, rows, emptyText) {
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

const slugify = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

// ---- guest sessions -------------------------------------------------------------------------
/** Starts a guest session and opens the sample project. Shows why, when it cannot. */
async function startGuestSession(slot, trigger) {
  trigger.disabled = true;
  slot.replaceChildren();
  try {
    const out = await api("POST", "/api/demo/start", {});
    await loadMe();
    state.guestEnded = false;
    go(projectPath(out.org.id, out.project.id));
  } catch (error) {
    const text =
      error instanceof ApiError && error.status === 429
        ? "You have opened a few demo workspaces already. Please try again later, or create a free account."
        : error instanceof ApiError && error.status === 404
          ? "The demo is switched off on this server. You can still create a free account."
          : error instanceof Error
            ? error.message
            : "Could not open the demo workspace";
    slot.append(notice("error", text));
  } finally {
    trigger.disabled = false;
  }
}

/** What the server says a guest session gets (the numbers come from its code, not from this file). */
async function loadDemoInfo() {
  try {
    return await api("GET", "/api/demo", undefined, {}, { quiet: true });
  } catch {
    return null; // the page still explains the demo, just without numbers
  }
}

/** False only when the server says guest sessions are off; if it cannot be asked, the offer stays. */
async function demoIsOn() {
  const info = await loadDemoInfo();
  return info === null || info.enabled !== false;
}

const minutesText = (minutes) =>
  minutes === 60
    ? "one hour"
    : minutes % 60 === 0
      ? `${String(minutes / 60)} hours`
      : `${String(minutes)} minutes`;

/** The demo screen. The site links here, so a click (not a page load) makes the session. */
async function tryPage() {
  const info = await loadDemoInfo();
  const limits = info?.limits;
  const slot = h("div");
  const go_ = h("button", { type: "button", class: "primary big" }, "Open the demo workspace");
  go_.addEventListener("click", () => startGuestSession(slot, go_));
  const off = info !== null && info.enabled === false;
  if (off) {
    mount(
      h(
        "section",
        { class: "card auth" },
        h("h1", {}, "The demo workspace is not available"),
        h(
          "p",
          { class: "muted" },
          "The demo is switched off on this server right now. You can still create a free account or sign in.",
        ),
        h(
          "div",
          { class: "actions" },
          h("a", { class: "btn-link big", href: "/sign-up" }, "Create a free account"),
          h("a", { class: "btn-ghost big", href: "/sign-in" }, "Sign in"),
        ),
      ),
    );
    return;
  }
  const rules = limits
    ? [
        h(
          "li",
          {},
          `Up to ${String(limits.projects)} projects, ${String(limits.rules)} rules, ${String(limits.keys)} test API keys and ${String(limits.listEntries)} list entries.`,
        ),
        h(
          "li",
          {},
          `Rules are limited to windows of at most ${minutesText(limits.maxWindowMinutes)}. Guest traffic shares a small budget.`,
        ),
        h("li", {}, "No invites, no live keys, no email, no two-step sign-in."),
        h(
          "li",
          {},
          `You can open a demo workspace ${String(limits.startsPerHour)} times an hour from one address.`,
        ),
      ]
    : [h("li", {}, "No invites, no live keys, no email, no two-step sign-in.")];
  mount(
    h(
      "section",
      { class: "card auth" },
      h("h1", {}, "Try the demo workspace"),
      state.guestEnded
        ? notice(
            "warn",
            "Your demo session ended and its data was deleted. Open a new one any time.",
          )
        : null,
      h(
        "p",
        { class: "muted" },
        `No sign-up and no email. You get a private sample workspace with a project and ${limits ? String(limits.sampleRules) : "a few"} rules${limits ? ` for ${minutesText(limits.minutes)}` : ""}. Then everything in it is deleted.`,
      ),
      h("ul", { class: "plain" }, rules),
      slot,
      h("div", { class: "actions" }, go_),
      h(
        "p",
        { class: "muted" },
        "Want to keep your work? ",
        link("/sign-up", "Create a free account"),
        " or ",
        link("/sign-in", "sign in"),
        ".",
      ),
    ),
  );
}

// ---- welcome --------------------------------------------------------------------------------
function welcomePage(demoOn) {
  const step = (n, title, text) =>
    h(
      "li",
      {},
      h("span", { class: "num" }, String(n)),
      h("div", {}, h("b", {}, title), h("p", {}, text)),
    );
  mount(
    h(
      "section",
      { class: "hero" },
      h("p", { class: "eyebrow" }, "Gatekeeper dashboard"),
      h("h1", {}, "Set rate limits for your API in a few minutes"),
      h(
        "p",
        { class: "lead" },
        "Gatekeeper decides whether each request to your API is allowed, challenged or blocked. This dashboard is where you set it up: make a project, get an API key, write a rule and test it on fake traffic before it goes live.",
      ),
      h(
        "div",
        { class: "actions" },
        demoOn ? h("a", { class: "btn-link big", href: "/demo" }, "Open the demo workspace") : null,
        h(
          "a",
          { class: demoOn ? "btn-ghost big" : "btn-link big", href: "/sign-up" },
          "Create a free account",
        ),
        h("a", { class: "btn-ghost big", href: "/sign-in" }, "Sign in"),
      ),
      h(
        "p",
        { class: "muted" },
        "New here? After you sign up, one button sets up a sample project for you.",
      ),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "What you will do"),
      h(
        "ol",
        { class: "steps" },
        step(
          1,
          "Create an account",
          "An email and a password of at least 10 characters. Two-step sign-in is optional.",
        ),
        step(
          2,
          "Make a project",
          "One project for each app you protect. It holds the keys, rules and lists.",
        ),
        step(
          3,
          "Create an API key",
          "Your server uses the key to ask Gatekeeper about each request. It is shown once.",
        ),
        step(
          4,
          "Add a rule and test it",
          "For example 5 login attempts a minute. Press Test to replay fake traffic. Nothing is saved.",
        ),
      ),
    ),
    h(
      "p",
      { class: "muted" },
      "This is a portfolio project, so use a throwaway password and expect data to be cleared now and then. ",
      external(SITE_URL, "Back to the project site"),
      " or ",
      external(`${SITE_URL}api-docs.html`, "read the API docs"),
      ".",
    ),
  );
}

// ---- sign in --------------------------------------------------------------------------------
/** Tries to sign in right after sign-up. True when it worked and the page has moved on. */
async function signInQuietly(emailValue, passwordValue) {
  try {
    const result = await api(
      "POST",
      "/api/auth/login",
      { email: emailValue, password: passwordValue },
      {},
      { quiet: true },
    );
    if (result.mfaRequired === true) return false;
    await loadMe();
    afterSignIn();
    return true;
  } catch {
    return false;
  }
}

/** The address just used to create an account, so the sign-in form does not ask for it again. */
let lastEmail = "";

function authPage(mode, demoOn) {
  const signup = mode === "signup";
  const slot = h("div");
  const email = h("input", { type: "email", autocomplete: "email", required: true });
  if (!signup && lastEmail !== "") email.value = lastEmail;
  const password = h("input", {
    type: "password",
    autocomplete: signup ? "new-password" : "current-password",
    required: true,
    minLength: signup ? 10 : 1,
  });
  const submit = h(
    "button",
    { type: "submit", class: "primary" },
    signup ? "Create account" : "Sign in",
  );
  const form = h(
    "form",
    {
      onsubmit: async (event) => {
        event.preventDefault();
        submit.disabled = true;
        const ok = await attempt(slot, () =>
          api("POST", signup ? "/api/auth/signup" : "/api/auth/login", {
            email: email.value,
            password: password.value,
          }),
        );
        submit.disabled = false;
        if (ok && !signup && ok.mfaRequired === true) {
          form.replaceWith(secondStep(ok.challenge));
        } else if (ok && signup) {
          // Sign-up itself opens no session, and answers the same whether or not the address was
          // already registered. So sign in with the details just typed: for a new account that
          // works at once, and for an address that was already taken the password is simply wrong,
          // which looks like any other failed sign-in.
          lastEmail = email.value;
          const signedIn = await signInQuietly(email.value, password.value);
          if (signedIn) return;
          form.replaceWith(
            h(
              "div",
              {},
              notice("ok", "Your account is created."),
              h(
                "p",
                {},
                link("/sign-in", "Sign in"),
                " to continue. We also sent a confirmation email to the address you gave; look in your spam folder if you want it.",
              ),
            ),
          );
        } else if (ok) {
          await loadMe();
          afterSignIn();
        }
      },
    },
    field("Email", email),
    field("Password", password, signup ? "(at least 10 characters)" : undefined),
    slot,
    h("div", { class: "actions" }, submit),
  );
  mount(
    h(
      "section",
      { class: "card auth auth-page" },
      h("h1", {}, signup ? "Create your account" : "Sign in"),
      h(
        "p",
        { class: "muted" },
        signup
          ? "Free. You get a sample project to try right away."
          : "Welcome back. Sign in to manage your projects, keys and rules.",
      ),
      form,
      h(
        "p",
        { class: "muted" },
        signup ? "Already have an account? " : "New here? ",
        link(signup ? "/sign-in" : "/sign-up", signup ? "Sign in" : "Create an account"),
      ),
      signup ? null : h("p", { class: "muted" }, link("/forgot-password", "Forgot password?")),
      demoOn ? h("p", { class: "or", "aria-hidden": "true" }, "or") : null,
      demoOn
        ? h(
            "a",
            { class: "btn-ghost big block", href: "/demo" },
            "Try the demo workspace (no sign-up)",
          )
        : null,
    ),
  );
}

/** The second sign-in step: a code from the authenticator app, or one of the saved recovery codes. */
function secondStep(challenge) {
  const slot = h("div");
  let useRecovery = false;
  const input = h("input", {
    type: "text",
    inputMode: "numeric",
    autocomplete: "one-time-code",
    required: true,
    maxLength: 64,
  });
  const label = h("label", {}, "Code from your authenticator app");
  const submit = h("button", { type: "submit", class: "primary" }, "Verify");
  const toggle = button("Use a recovery code instead", () => {
    useRecovery = !useRecovery;
    label.textContent = useRecovery ? "Recovery code" : "Code from your authenticator app";
    toggle.textContent = useRecovery
      ? "Use a code from the app instead"
      : "Use a recovery code instead";
    input.inputMode = useRecovery ? "text" : "numeric";
    input.value = "";
  });
  return h(
    "form",
    {
      onsubmit: async (event) => {
        event.preventDefault();
        submit.disabled = true;
        const ok = await attempt(slot, () =>
          api(
            "POST",
            "/api/auth/login/mfa",
            useRecovery
              ? { challenge, recoveryCode: input.value }
              : { challenge, code: input.value },
          ),
        );
        submit.disabled = false;
        if (ok) {
          await loadMe();
          afterSignIn();
        }
      },
    },
    h("p", {}, "Your password was right. Enter the second step to finish signing in."),
    h("div", {}, label, input),
    slot,
    h("div", { class: "actions" }, submit, toggle),
    h(
      "p",
      { class: "muted" },
      "Codes stop working after a few wrong tries or five minutes. ",
      link("/sign-in", "Start again"),
    ),
  );
}

function forgotPage() {
  const slot = h("div");
  const email = h("input", { type: "email", autocomplete: "email", required: true });
  const form = h(
    "form",
    {
      onsubmit: async (event) => {
        event.preventDefault();
        await attempt(
          slot,
          () => api("POST", "/api/auth/forgot", { email: email.value }),
          "If that address has an account, a reset link is on its way. It works once and expires in 30 minutes.",
        );
      },
    },
    field("Email", email),
    slot,
    h(
      "div",
      { class: "actions" },
      h("button", { type: "submit", class: "primary" }, "Send reset link"),
    ),
  );
  mount(
    h(
      "section",
      { class: "card auth" },
      h("h1", {}, "Reset your password"),
      form,
      h("p", { class: "muted" }, link("/sign-in", "Back to sign in")),
    ),
  );
}

function resetPage(token) {
  const slot = h("div");
  const password = h("input", {
    type: "password",
    autocomplete: "new-password",
    required: true,
    minLength: 10,
  });
  const form = h(
    "form",
    {
      onsubmit: async (event) => {
        event.preventDefault();
        const ok = await attempt(slot, () =>
          api("POST", "/api/auth/reset", { token, password: password.value }),
        );
        if (ok) {
          state.user = null;
          form.replaceWith(
            h(
              "div",
              {},
              notice(
                "ok",
                "Password changed. You were signed out everywhere; sign in with the new one.",
              ),
              h("p", {}, link("/sign-in", "Go to sign in")),
            ),
          );
        }
      },
    },
    field("New password", password, "(at least 10 characters)"),
    slot,
    h(
      "div",
      { class: "actions" },
      h("button", { type: "submit", class: "primary" }, "Set new password"),
    ),
  );
  mount(h("section", { class: "card auth" }, h("h1", {}, "Choose a new password"), form));
}

async function verifyPage(token) {
  const slot = h("div");
  mount(h("section", { class: "card auth" }, h("h1", {}, "Confirming your email"), slot));
  const ok = await attempt(
    slot,
    () => api("POST", "/api/auth/verify", { token }),
    "Your email address is confirmed.",
  );
  if (ok) state.user = null; // reload the account on the next screen
  slot.append(h("p", {}, link("/dashboard", "Continue")));
}

async function loadMe() {
  const me = await api("GET", "/api/me");
  state.user = me.user;
  state.orgs = me.orgs;
  state.mfaEnabled = me.mfaEnabled === true;
}

// ---- account security (two-step sign-in) ----------------------------------------------------
async function securityPage() {
  await loadMe();
  const body = h("div");
  const show = (...nodes) => {
    body.replaceChildren(...nodes.flat());
  };
  const render = () => (state.mfaEnabled ? showOn() : showOff());

  const recoveryView = (codes, intro) => {
    const copied = h("span", { class: "muted" });
    show(
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Your recovery codes"),
        notice("warn", [
          h("strong", {}, intro),
          h(
            "p",
            {},
            "Each code works once if you lose your authenticator app. They are shown only now: save them somewhere safe.",
          ),
        ]),
        h(
          "ul",
          { class: "secret mono" },
          codes.map((c) => h("li", {}, c)),
        ),
        h(
          "div",
          { class: "actions" },
          button("Copy", async () => {
            try {
              await navigator.clipboard.writeText(codes.join("\n"));
              copied.textContent = " Copied.";
            } catch {
              copied.textContent = " Could not copy: select the codes and copy them by hand.";
            }
          }),
          copied,
          button(
            "I saved them",
            async () => {
              await loadMe();
              render();
            },
            "primary",
          ),
        ),
      ),
    );
  };

  const showOff = () => {
    const slot = h("div");
    show(
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Two-step sign-in is off"),
        h(
          "p",
          {},
          "Add a second step to sign-in: a 6-digit code from an authenticator app such as Google Authenticator or Authy.",
        ),
        slot,
        h(
          "div",
          { class: "actions" },
          button(
            "Set up two-step sign-in",
            async () => {
              const setup = await attempt(slot, () => api("POST", "/api/mfa/setup", {}));
              if (setup) showSetup(setup);
            },
            "primary",
          ),
        ),
      ),
    );
  };

  const showSetup = (setup) => {
    const slot = h("div");
    const password = h("input", {
      type: "password",
      autocomplete: "current-password",
      required: true,
    });
    const code = h("input", {
      type: "text",
      inputMode: "numeric",
      autocomplete: "one-time-code",
      required: true,
      maxLength: 64,
    });
    const submit = h("button", { type: "submit", class: "primary" }, "Turn on");
    show(
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Set up two-step sign-in"),
        h(
          "p",
          {},
          "Add this key to your authenticator app (enter it by hand, or open the link on a phone that has one):",
        ),
        h("div", { class: "secret mono" }, setup.secret),
        h("p", {}, link(setup.otpauthUri, "Open in an authenticator app")),
        h(
          "form",
          {
            onsubmit: async (event) => {
              event.preventDefault();
              submit.disabled = true;
              const done = await attempt(slot, () =>
                api("POST", "/api/mfa/enable", { password: password.value, code: code.value }),
              );
              submit.disabled = false;
              if (done) {
                state.mfaEnabled = true;
                recoveryView(done.recoveryCodes, "Two-step sign-in is on.");
              }
            },
          },
          field("Your password", password),
          field("The 6-digit code the app shows now", code),
          slot,
          h("div", { class: "actions" }, submit, button("Cancel", render)),
        ),
      ),
    );
  };

  const showOn = () => {
    const offSlot = h("div");
    const offPassword = h("input", {
      type: "password",
      autocomplete: "current-password",
      required: true,
    });
    const offCode = h("input", {
      type: "text",
      autocomplete: "one-time-code",
      required: true,
      maxLength: 64,
    });
    let offRecovery = false;
    const offLabel = h("label", {}, "A code from the app");
    const offToggle = button("Use a recovery code instead", () => {
      offRecovery = !offRecovery;
      offLabel.textContent = offRecovery ? "A recovery code" : "A code from the app";
      offToggle.textContent = offRecovery
        ? "Use a code from the app instead"
        : "Use a recovery code instead";
      offCode.value = "";
    });
    const newSlot = h("div");
    const newPassword = h("input", {
      type: "password",
      autocomplete: "current-password",
      required: true,
    });
    const newCode = h("input", {
      type: "text",
      inputMode: "numeric",
      autocomplete: "one-time-code",
      required: true,
      maxLength: 64,
    });
    show(
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Two-step sign-in is on"),
        h("p", {}, "Signing in asks for a code from your authenticator app after the password."),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Get new recovery codes"),
        h("p", {}, "This replaces your saved codes: the old ones stop working."),
        h(
          "form",
          {
            onsubmit: async (event) => {
              event.preventDefault();
              const done = await attempt(newSlot, () =>
                api("POST", "/api/mfa/recovery-codes", {
                  password: newPassword.value,
                  code: newCode.value,
                }),
              );
              if (done) recoveryView(done.recoveryCodes, "These are your new recovery codes.");
            },
          },
          field("Your password", newPassword),
          field("The 6-digit code the app shows now", newCode),
          newSlot,
          h("div", { class: "actions" }, h("button", { type: "submit" }, "Replace recovery codes")),
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Turn two-step sign-in off"),
        h(
          "form",
          {
            onsubmit: async (event) => {
              event.preventDefault();
              const done = await attempt(offSlot, () =>
                api(
                  "POST",
                  "/api/mfa/disable",
                  offRecovery
                    ? { password: offPassword.value, recoveryCode: offCode.value }
                    : { password: offPassword.value, code: offCode.value },
                ),
              );
              if (done) {
                state.mfaEnabled = false;
                render();
              }
            },
          },
          field("Your password", offPassword),
          h("div", {}, offLabel, offCode),
          offSlot,
          h(
            "div",
            { class: "actions" },
            h("button", { type: "submit", class: "danger" }, "Turn off"),
            offToggle,
          ),
        ),
      ),
    );
  };

  mount(h("h1", {}, "Account security"), link("/dashboard", "Back to start"), body);
  render();
}

// ---- organizations --------------------------------------------------------------------------
async function orgsPage() {
  await loadMe();
  if (state.user.guest && state.orgs[0]) {
    go(`/orgs/${state.orgs[0].id}`, { replace: true });
    return;
  }
  const slot = h("div");
  const name = h("input", { required: true, maxLength: 120 });
  const slug = h("input", { required: true, pattern: "[a-z0-9][a-z0-9\\-]{1,62}" });
  let edited = false;
  slug.addEventListener("input", () => {
    edited = true;
  });
  name.addEventListener("input", () => {
    if (!edited) slug.value = slugify(name.value);
  });
  const guideSlot = h("div");
  const sampleButton = button(
    "Set up a sample project for me",
    async () => {
      sampleButton.disabled = true;
      const to = await attempt(guideSlot, createSample);
      sampleButton.disabled = false;
      if (to) go(to);
    },
    "primary",
  );
  mount(
    h("h1", {}, "Your organizations"),
    h(
      "section",
      { class: "card guide" },
      h("h2", {}, state.orgs.length === 0 ? "Start here" : "How this works"),
      h(
        "ol",
        { class: "plain" },
        h(
          "li",
          {},
          h("b", {}, "Organization: "),
          "your team or company. It owns projects and members.",
        ),
        h(
          "li",
          {},
          h("b", {}, "Project: "),
          "one app you protect. It has its own API keys, rules and lists.",
        ),
        h(
          "li",
          {},
          h("b", {}, "API key: "),
          "what your server sends to Gatekeeper. Shown once, stored only as a hash.",
        ),
        h(
          "li",
          {},
          h("b", {}, "Rule: "),
          "the limit, for example 5 login requests a minute. Try it on fake traffic first.",
        ),
      ),
      state.orgs.length === 0
        ? h(
            "p",
            {},
            "The quickest way to see it all: one click creates an organization, a project and a login rule that you can open, change and test.",
          )
        : null,
      guideSlot,
      state.orgs.length === 0 ? h("div", { class: "actions" }, sampleButton) : null,
    ),
    h(
      "section",
      { class: "card" },
      table(
        ["Name", "Slug"],
        state.orgs.map((o) => [link(`/orgs/${o.id}`, o.name), h("code", {}, o.slug)]),
        "You are not in an organization yet. Create one below.",
      ),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Create an organization"),
      h(
        "form",
        {
          onsubmit: async (event) => {
            event.preventDefault();
            const out = await attempt(slot, () =>
              api("POST", "/api/orgs", { name: name.value, slug: slug.value }),
            );
            if (out) go(`/orgs/${out.org.id}`);
          },
        },
        h(
          "div",
          { class: "row" },
          field("Name", name),
          field("Slug", slug, "(lowercase letters, digits, dashes)"),
        ),
        slot,
        h("div", { class: "actions" }, h("button", { type: "submit", class: "primary" }, "Create")),
      ),
    ),
  );
}

/** One click: an organization, a project and a login rule, then open the project. */
async function createSample() {
  const suffix = Math.random().toString(36).slice(2, 7);
  const { org } = await api("POST", "/api/orgs", {
    name: "Sample organization",
    slug: `sample-${suffix}`,
  });
  const { project } = await api("POST", `/api/orgs/${org.id}/projects`, {
    name: "Sample app",
    slug: "sample-app",
  });
  await api("POST", `/api/orgs/${org.id}/projects/${project.id}/rules`, {
    id: "login-limit",
    routes: ["/api/login"],
    methods: ["POST"],
    algorithm: "sliding_window_counter",
    limit: 5,
    windowMs: 60000,
    burst: 0,
    mode: "enforce",
    penalty: PRESETS.repeat,
  });
  await loadMe();
  return projectPath(org.id, project.id);
}

async function roleIn(orgId) {
  if (state.roles.has(orgId)) return state.roles.get(orgId);
  let role = "viewer";
  try {
    const { members } = await api("GET", `/api/orgs/${orgId}/members`);
    role = members.find((m) => m.userId === state.user.id)?.role ?? "viewer";
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 403) throw error;
  }
  state.roles.set(orgId, role);
  return role;
}

async function orgPage(orgId) {
  await loadMe();
  const org = state.orgs.find((o) => o.id === orgId);
  if (!org) return mount(notice("error", "Organization not found"), link("/dashboard", "Back"));
  const role = await roleIn(orgId);
  const canWrite = role !== "viewer";
  const isOwner = role === "owner";
  const base = `/api/orgs/${orgId}`;
  const { projects } = await api("GET", `${base}/projects`);

  const createSlot = h("div");
  const pName = h("input", { required: true, maxLength: 120 });
  const pSlug = h("input", { required: true, pattern: "[A-Za-z0-9_\\-]{1,64}" });
  let edited = false;
  pSlug.addEventListener("input", () => {
    edited = true;
  });
  pName.addEventListener("input", () => {
    if (!edited) pSlug.value = slugify(pName.value);
  });

  const sections = [
    crumbs(link("/orgs", "Organizations"), org.name),
    h("h1", {}, org.name),
    h("p", { class: "muted" }, "Your role: ", h("span", { class: "pill" }, role)),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Projects"),
      table(
        ["Name", "Slug", "If Gatekeeper is unreachable"],
        projects.map((p) => [
          link(projectPath(orgId, p.id), p.name),
          h("code", {}, p.slug),
          p.failMode === "open" ? "let requests through" : "block requests",
        ]),
        "No projects yet.",
      ),
      canWrite
        ? h(
            "form",
            {
              onsubmit: async (event) => {
                event.preventDefault();
                const out = await attempt(createSlot, () =>
                  api("POST", `${base}/projects`, { name: pName.value, slug: pSlug.value }),
                );
                if (out) go(projectPath(orgId, out.project.id));
              },
            },
            h("h2", {}, "New project"),
            h("div", { class: "row" }, field("Name", pName), field("Slug", pSlug)),
            createSlot,
            h(
              "div",
              { class: "actions" },
              h("button", { type: "submit", class: "primary" }, "Create project"),
            ),
          )
        : h("p", { class: "muted" }, "Viewers can look but not change things."),
    ),
  ];
  // Guests have no members to manage and nobody to invite (ADR-022).
  if (canWrite && state.user.guest) sections.push(await auditSection(orgId));
  else if (canWrite) sections.push(await membersSection(orgId, isOwner), await auditSection(orgId));
  if (!state.user.guest)
    sections.push(
      h(
        "p",
        { class: "muted" },
        "Your user ID (share it so an owner can add you): ",
        h("code", {}, state.user.id),
      ),
    );
  mount(sections);
}

async function membersSection(orgId, isOwner) {
  const base = `/api/orgs/${orgId}/members`;
  const { members } = await api("GET", base);
  const slot = h("div");
  const userId = h("input", { placeholder: "User ID", required: true });
  const role = h(
    "select",
    {},
    ["viewer", "admin", "owner"].map((r) => h("option", { value: r }, r)),
  );
  const reload = () => router();
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Members"),
    table(
      ["User ID", "Role", ""],
      members.map((m) => [
        h("code", {}, m.userId),
        m.role,
        isOwner && m.userId !== state.user.id
          ? button(
              "Remove",
              async () => {
                if (
                  await attempt(slot, () =>
                    api("DELETE", `${base}/${encodeURIComponent(m.userId)}`),
                  )
                )
                  reload();
              },
              "danger",
            )
          : null,
      ]),
      "No members.",
    ),
    slot,
    isOwner
      ? h(
          "form",
          {
            onsubmit: async (event) => {
              event.preventDefault();
              if (
                await attempt(slot, () =>
                  api("PUT", `${base}/${encodeURIComponent(userId.value.trim())}`, {
                    role: role.value,
                  }),
                )
              )
                reload();
            },
          },
          h("div", { class: "row" }, field("Add or change a member", userId), field("Role", role)),
          h("div", { class: "actions" }, h("button", { type: "submit" }, "Save member")),
        )
      : null,
  );
}

async function auditSection(orgId) {
  const { entries } = await api("GET", `/api/orgs/${orgId}/audit?limit=25`);
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Recent changes"),
    table(
      ["When", "Who", "What", "Target"],
      entries.map((e) => [
        when(e.at),
        h("code", {}, e.actorId.slice(0, 8)),
        e.action,
        `${e.targetType} ${e.targetId.slice(0, 8)}`,
      ]),
      "Nothing yet.",
    ),
  );
}

// ---- project --------------------------------------------------------------------------------
async function projectPage(orgId, projectId, section = "") {
  await loadMe();
  const org = state.orgs.find((o) => o.id === orgId);
  if (!org) return mount(notice("error", "Organization not found"), link("/orgs", "Back"));
  const role = await roleIn(orgId);
  const canWrite = role !== "viewer";
  const base = `/api/orgs/${orgId}/projects/${projectId}`;
  const { project } = await api("GET", base);
  const head = [
    crumbs(link("/orgs", "Organizations"), link(`/orgs/${orgId}`, org.name), project.name),
    h("h1", {}, project.name),
  ];
  if (section === "") return await overviewPage(orgId, org, project, role, base);
  const body =
    section === "settings"
      ? settingsSection(orgId, project, role, base)
      : section === "keys"
        ? await keysSection(base, canWrite)
        : section === "rules"
          ? await rulesSection(base, canWrite)
          : await listsSection(base, canWrite);
  mount(...head, body);
}

/** The members list and the change history of one organization, each on its own address. */
async function orgSectionPage(orgId, which) {
  await loadMe();
  const org = state.orgs.find((o) => o.id === orgId);
  if (!org) return mount(notice("error", "Organization not found"), link("/orgs", "Back"));
  if (state.user.guest) return go("/dashboard", { replace: true });
  const role = await roleIn(orgId);
  const head = [
    crumbs(
      link("/orgs", "Organizations"),
      link(`/orgs/${orgId}`, org.name),
      which === "members" ? "Members" : "Audit log",
    ),
    h("h1", {}, which === "members" ? "Members" : "Audit log"),
  ];
  if (which === "members") {
    if (role === "viewer")
      return mount(...head, notice("warn", "Only owners and admins can see members."));
    return mount(...head, await membersSection(orgId, role === "owner"));
  }
  if (role === "viewer")
    return mount(...head, notice("warn", "Only owners and admins can see the audit log."));
  mount(...head, await auditSection(orgId));
}

/** The command a person runs to ask Gatekeeper about one request. The key is a placeholder, never a real key. */
function curlCommand() {
  return [
    `curl -X POST ${API_URL}/v1/check \\`,
    '  -H "Authorization: Bearer YOUR_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '{"subject":{"type":"user","value":"test"},"route":"/api/login","method":"POST"}'`,
  ].join("\n");
}

/**
 * Says plainly that this screen shows no request counts, and how to make some. The dashboard has no
 * per-project allow and deny numbers to read, so nothing here is estimated or filled in.
 */
function activityCard(keys) {
  const command = curlCommand();
  const copied = h("span", { class: "muted", role: "status" });
  const active = keys.filter((k) => k.status === "active");
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Send a request to see activity"),
    h(
      "p",
      { class: "muted" },
      "This screen does not count requests yet. Ask Gatekeeper about one with the command below, and the answer comes back at once: ",
      h("code", {}, "allow"),
      ", ",
      h("code", {}, "deny"),
      " or ",
      h("code", {}, "challenge"),
      ". Run it more often than a rule allows and it turns to deny.",
    ),
    active.length > 0
      ? h(
          "p",
          { class: "muted" },
          "Put one of this project's keys in place of YOUR_API_KEY. It starts with ",
          h("code", {}, `${active[0].prefix}…`),
          " and was shown once when you made it.",
        )
      : h(
          "p",
          { class: "muted" },
          "This project has no active key yet. Make one on the Keys screen first, then use it in place of YOUR_API_KEY.",
        ),
    h("pre", { class: "code" }, command),
    h(
      "div",
      { class: "actions" },
      button("Copy the command", async () => {
        try {
          await navigator.clipboard.writeText(command);
          copied.textContent = " Copied.";
        } catch {
          copied.textContent = " Could not copy; select the text and copy it.";
        }
      }),
      copied,
    ),
    h(
      "p",
      { class: "muted" },
      "The first call can take a minute while the free server wakes up. Changes you make here reach the API within seconds.",
    ),
  );
}

const stat = (label, value, detail, href) =>
  h(
    "a",
    { class: "stat", href },
    h("span", { class: "stat-label" }, label),
    h("b", { class: "stat-value" }, String(value)),
    h("span", { class: "muted" }, detail),
  );

/** The project's home: what is set up, what changed lately and how to try it. Everything comes from the server. */
async function overviewPage(orgId, org, project, role, base) {
  const [{ rules }, { keys }, lists, audit] = await Promise.all([
    api("GET", `${base}/rules`),
    api("GET", `${base}/keys`),
    api("GET", `${base}/lists`),
    // A person who may not read the audit log still gets the rest of the screen.
    api("GET", `/api/orgs/${orgId}/audit?limit=5`).catch(() => ({ entries: null })),
  ]);
  const guest = state.user.guest !== undefined;
  const here = projectPath(orgId, project.id);
  const activeKeys = keys.filter((k) => k.status === "active").length;
  const entries = lists.allowlist.length + lists.denylist.length;
  const sample = guest ? h("span", { class: "pill sample" }, "Sample data") : null;
  mount(
    crumbs(link("/orgs", "Organizations"), link(`/orgs/${orgId}`, org.name), project.name),
    h("h1", {}, "Overview"),
    h(
      "p",
      { class: "muted" },
      project.name,
      " · your role: ",
      h("span", { class: "pill" }, role),
      " ",
      sample,
      " ",
      link(`${here}/settings`, "Project settings"),
    ),
    guest
      ? notice(
          "warn",
          "This is a sample workspace made for you. It works like a real one, and all of it is deleted after the demo hour.",
        )
      : null,
    h(
      "div",
      { class: "stats" },
      stat(
        "Rules",
        rules.length,
        rules.length === 1 ? "rule is set" : "rules are set",
        `${here}/rules`,
      ),
      stat("API keys", activeKeys, activeKeys === 1 ? "active key" : "active keys", `${here}/keys`),
      stat(
        "List entries",
        entries,
        `${String(lists.allowlist.length)} allowed, ${String(lists.denylist.length)} denied`,
        `${here}/lists`,
      ),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Rules"),
      table(
        ["Rule", "Limit", "Mode"],
        rules
          .slice(0, 5)
          .map((r) => [
            h("strong", {}, r.key),
            `${r.spec.algorithm.replaceAll("_", " ")}: ${describeRule(r.spec)}`,
            r.spec.mode === "dry_run" ? h("span", { class: "pill" }, "trial") : "enforcing",
          ]),
        "No rules yet. Add one on the Rules screen.",
      ),
      rules.length > 5
        ? h("p", { class: "muted" }, link(`${here}/rules`, `All ${String(rules.length)} rules`))
        : null,
    ),
    activityCard(keys),
    audit.entries === null
      ? null
      : h(
          "section",
          { class: "card" },
          h("h2", {}, "Latest changes"),
          table(
            ["When", "Who", "What", "Target"],
            audit.entries.map((e) => [
              when(e.at),
              h("code", {}, e.actorId.slice(0, 8)),
              e.action,
              `${e.targetType} ${e.targetId.slice(0, 8)}`,
            ]),
            "Nothing yet.",
          ),
          guest
            ? null
            : h("p", { class: "muted" }, link(`/orgs/${orgId}/audit`, "Open the audit log")),
        ),
  );
}

function settingsSection(orgId, project, role, base) {
  const slot = h("div");
  const name = h("input", { value: project.name, disabled: role === "viewer" });
  const failMode = h(
    "select",
    { disabled: role === "viewer" },
    h(
      "option",
      { value: "open", selected: project.failMode === "open" },
      "Let requests through (fail open)",
    ),
    h(
      "option",
      { value: "closed", selected: project.failMode === "closed" },
      "Block requests (fail closed)",
    ),
  );
  const depth = h("input", {
    type: "number",
    min: 0,
    max: 10,
    value: String(project.trustedProxyDepth),
    disabled: role === "viewer",
  });
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Settings"),
    h(
      "p",
      { class: "muted" },
      "Project ID: ",
      h("code", {}, project.id),
      " · config version ",
      String(project.configVersion),
    ),
    h(
      "div",
      { class: "row" },
      field("Name", name),
      field("When Gatekeeper cannot decide", failMode),
      field("Proxies in front of your app", depth, "(for client IP detection)"),
    ),
    slot,
    role === "viewer"
      ? null
      : h(
          "div",
          { class: "actions" },
          button(
            "Save settings",
            async () => {
              await attempt(
                slot,
                () =>
                  api("PATCH", base, {
                    name: name.value,
                    failMode: failMode.value,
                    trustedProxyDepth: Number(depth.value),
                  }),
                "Saved. The change reaches the API within seconds.",
              );
            },
            "primary",
          ),
          role === "owner"
            ? button(
                "Delete project",
                async () => {
                  if (!confirm(`Delete ${project.name}? Its keys stop working immediately.`))
                    return;
                  if (await attempt(slot, () => api("DELETE", base))) go(`/orgs/${orgId}`);
                },
                "danger",
              )
            : null,
        ),
  );
}

async function keysSection(base, canWrite) {
  const { keys } = await api("GET", `${base}/keys`);
  const slot = h("div");
  const secret = h("div");
  const label = h("input", { placeholder: "for example: production" });
  const reload = () => router();
  const showSecret = (title, key) => {
    secret.replaceChildren(
      notice("warn", [
        h("strong", {}, title),
        h("p", {}, "Copy it now. It is shown once and cannot be retrieved later."),
        h("div", { class: "secret mono" }, key),
        h(
          "div",
          { class: "actions" },
          button("Copy", () => navigator.clipboard?.writeText(key)),
        ),
      ]),
    );
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "API keys"),
    secret,
    table(
      ["Key", "Label", "Status", ""],
      keys.map((k) => [
        h("code", {}, `${k.prefix}…`),
        k.label || h("span", { class: "muted" }, "(none)"),
        k.status === "active" && k.rotatingUntil
          ? `rotating until ${when(k.rotatingUntil)}`
          : k.status,
        canWrite && k.status === "active"
          ? h(
              "span",
              {},
              button(
                "Rotate",
                async () => {
                  const out = await attempt(slot, () => api("POST", `${base}/keys/${k.id}/rotate`));
                  if (out) {
                    showSecret("New key", out.key);
                    slot.append(
                      notice(
                        "ok",
                        `The old key keeps working until ${when(out.oldKeyValidUntil)}.`,
                      ),
                    );
                  }
                },
                "link",
              ),
              button(
                "Revoke",
                async () => {
                  if (!confirm("Revoke this key? Anything using it stops being protected.")) return;
                  if (await attempt(slot, () => api("POST", `${base}/keys/${k.id}/revoke`)))
                    reload();
                },
                "link",
              ),
            )
          : null,
      ]),
      "No keys yet.",
    ),
    slot,
    canWrite
      ? h(
          "div",
          {},
          h("div", { class: "row" }, field("Label", label)),
          h(
            "div",
            { class: "actions" },
            button(
              "Create key",
              async () => {
                const out = await attempt(slot, () =>
                  api("POST", `${base}/keys`, { label: label.value, scopes: ["check"] }),
                );
                if (out) {
                  showSecret("Your new key", out.key);
                  label.value = "";
                }
              },
              "primary",
            ),
          ),
        )
      : null,
  );
}

// ---- rules ----------------------------------------------------------------------------------
const PRESETS = {
  none: undefined,
  repeat: {
    challengeAfter: 2,
    banAfter: 5,
    decayMs: 600000,
    banLadderMs: [60000, 600000, 3600000],
  },
};

const describeRule = (r) =>
  `${String(r.limit)} per ${String(r.windowMs / 1000)}s${r.burst ? `, burst ${String(r.burst)}` : ""}`;

async function rulesSection(base, canWrite) {
  const { rules } = await api("GET", `${base}/rules`);
  const editor = h("div");
  const open = (rule) => {
    editor.replaceChildren(ruleEditor(base, rule));
    editor.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Rules"),
    table(
      ["Rule", "Routes", "Limit", "Mode", "Version", ""],
      rules.map((r) => [
        h("strong", {}, r.key),
        r.spec.routes.map((x) => h("div", {}, h("code", {}, x))),
        `${r.spec.algorithm.replaceAll("_", " ")}: ${describeRule(r.spec)}`,
        r.spec.mode === "dry_run" ? h("span", { class: "pill" }, "trial") : "enforcing",
        String(r.version),
        canWrite ? button(canWrite ? "Edit" : "View", () => open(r), "link") : null,
      ]),
      "No rules yet. Without a rule nothing is limited.",
    ),
    canWrite
      ? h(
          "div",
          { class: "actions" },
          button("New rule", () => open(null), "primary"),
        )
      : null,
    editor,
  );
}

function ruleEditor(base, existing) {
  const spec = existing?.spec;
  const slot = h("div");
  const result = h("div");
  const id = h("input", {
    value: spec?.id ?? "",
    disabled: Boolean(spec),
    required: true,
    pattern: "[A-Za-z0-9_\\-]{1,64}",
  });
  const routes = h("textarea", { value: (spec?.routes ?? ["/api/*"]).join("\n") });
  const methods = h("input", {
    value: (spec?.methods ?? []).join(", "),
    placeholder: "all methods",
  });
  const algorithm = h(
    "select",
    {},
    ["fixed_window", "sliding_window_counter", "token_bucket", "concurrency"].map((a) =>
      h(
        "option",
        { value: a, selected: (spec?.algorithm ?? "sliding_window_counter") === a },
        a.replaceAll("_", " "),
      ),
    ),
  );
  const limit = h("input", { type: "number", min: 1, value: String(spec?.limit ?? 100) });
  const windowSeconds = h("input", {
    type: "number",
    min: 1,
    value: String((spec?.windowMs ?? 60000) / 1000),
  });
  const burst = h("input", { type: "number", min: 0, value: String(spec?.burst ?? 0) });
  const quota = h("input", {
    type: "number",
    min: 1,
    value: spec?.monthlyQuota ? String(spec.monthlyQuota) : "",
    placeholder: "none",
  });
  const mode = h(
    "select",
    {},
    h("option", { value: "enforce", selected: spec?.mode !== "dry_run" }, "Enforce"),
    h(
      "option",
      { value: "dry_run", selected: spec?.mode === "dry_run" },
      "Trial (never blocks, only reports)",
    ),
  );
  const preset = h(
    "select",
    { disabled: Boolean(spec) },
    h("option", { value: "none" }, "Just limit requests"),
    h("option", { value: "repeat" }, "Challenge, then ban repeat offenders"),
  );
  const pattern = h(
    "select",
    {},
    ["attack", "steady", "burst"].map((p) => h("option", { value: p }, p)),
  );

  const build = () => {
    const out = {
      ...(spec ?? {}),
      id: id.value.trim(),
      routes: routes.value
        .split("\n")
        .map((x) => x.trim())
        .filter(Boolean),
      algorithm: algorithm.value,
      limit: Number(limit.value),
      windowMs: Math.round(Number(windowSeconds.value) * 1000),
      burst: Number(burst.value || 0),
      mode: mode.value,
    };
    const m = methods.value
      .split(",")
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);
    if (m.length > 0) out.methods = m;
    else delete out.methods;
    if (quota.value !== "") out.monthlyQuota = Number(quota.value);
    else delete out.monthlyQuota;
    if (!spec && PRESETS[preset.value]) out.penalty = PRESETS[preset.value];
    return out;
  };

  const test = async () => {
    result.replaceChildren();
    const out = await attempt(slot, () =>
      api("POST", `${base}/simulate`, {
        rule: build(),
        pattern: pattern.value,
        subjects: 3,
        ratePerSecond: 1,
        durationMs: 60000,
      }),
    );
    if (!out) return;
    const s = out.summary;
    result.replaceChildren(
      notice("ok", [
        `Simulated 3 clients for one minute (${pattern.value} traffic): ${String(s.total)} requests, ${String(s.allowed)} allowed, ${String(s.blocked)} blocked`,
        s.firstBlockAtMs === null ? ". Nothing was blocked." : ".",
      ]),
    );
  };

  const save = async () => {
    result.replaceChildren();
    const rule = build();
    const out = await attempt(
      slot,
      () =>
        existing
          ? api("PUT", `${base}/rules/${encodeURIComponent(rule.id)}`, rule, {
              "if-match": String(existing.version),
            })
          : api("POST", `${base}/rules`, rule),
      "Saved. The change reaches the API within seconds.",
    );
    if (out) setTimeout(() => router(), 800);
  };

  return h(
    "div",
    { class: "card" },
    h("h2", {}, existing ? `Edit rule ${spec.id}` : "New rule"),
    h("div", { class: "row" }, field("Name", id), field("Algorithm", algorithm)),
    field("Routes", routes, "(one per line; * at the end matches everything below)"),
    h("div", { class: "row" }, field("Methods", methods, "(comma separated)"), field("Mode", mode)),
    h(
      "div",
      { class: "row" },
      field("Limit", limit),
      field("Per (seconds)", windowSeconds),
      field("Burst", burst, "(token bucket)"),
      field("Monthly quota", quota),
    ),
    field("Penalties", preset, existing ? "(kept as saved)" : undefined),
    slot,
    result,
    h(
      "div",
      { class: "actions" },
      button("Save rule", save, "primary"),
      h("span", { class: "muted" }, "Try it first:"),
      pattern,
      button("Test", test),
    ),
  );
}

// ---- lists ----------------------------------------------------------------------------------
const toLines = (entries) => entries.map((e) => `${e.type} ${e.value}`).join("\n");

function fromLines(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [type, ...rest] = line.split(/\s+/);
      return { type, value: rest.join(" ") };
    });
}

async function listsSection(base, canWrite) {
  const lists = await api("GET", `${base}/lists`);
  const slot = h("div");
  const allow = h("textarea", {
    value: toLines(lists.allowlist),
    disabled: !canWrite,
    placeholder: "ip 203.0.113.0/24",
  });
  const deny = h("textarea", {
    value: toLines(lists.denylist),
    disabled: !canWrite,
    placeholder: "ip 198.51.100.7",
  });
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Allow and deny lists"),
    h(
      "p",
      { class: "muted" },
      "One entry per line: ",
      h("code", {}, "ip"),
      ", ",
      h("code", {}, "api_key"),
      " or ",
      h("code", {}, "user"),
      " followed by the value. IPs may be ranges like 10.0.0.0/8. A denied client is always blocked; an allowed one skips the rules.",
    ),
    h("div", { class: "row" }, field("Always allow", allow), field("Always block", deny)),
    slot,
    canWrite
      ? h(
          "div",
          { class: "actions" },
          button(
            "Save lists",
            () =>
              attempt(
                slot,
                () =>
                  api("PUT", `${base}/lists`, {
                    allowlist: fromLines(allow.value),
                    denylist: fromLines(deny.value),
                  }),
                "Saved.",
              ),
            "primary",
          ),
        )
      : null,
  );
}

// ---- routing --------------------------------------------------------------------------------
/** Page titles in the "Name · Gatekeeper" style, one per screen. */
const TITLES = {
  "/": "Gatekeeper",
  "/sign-in": "Sign in",
  "/sign-up": "Create account",
  "/forgot-password": "Reset your password",
  "/reset-password": "Choose a new password",
  "/verify-email": "Confirm your email",
  "/demo": "Demo workspace",
  "/dashboard": "Overview",
  "/orgs": "Organizations",
  "/account/security": "Account security",
};
/** The name of the screen at an address, for the page title. */
function titleFor(path) {
  const fixed = TITLES[path];
  if (fixed !== undefined) return fixed;
  const at = where(path);
  if (at.project !== "")
    return (
      {
        "": "Overview",
        rules: "Rules",
        keys: "Keys",
        lists: "Lists",
        settings: "Project settings",
      }[at.section] ?? "Dashboard"
    );
  if (at.org !== "")
    return { "": "Projects", members: "Members", audit: "Audit log" }[at.section] ?? "Dashboard";
  return "Dashboard";
}

function setTitle(path) {
  document.title = path === "/" ? "Gatekeeper" : `${titleFor(path)} · Gatekeeper`;
}

/** Old #/ links (in emails already sent, in bookmarks) become the new paths. The token moves to the fragment of the new path. */
function upgradeOldLink() {
  if (!location.hash.startsWith("#")) return;
  const to = legacyHashToPath(location.hash);
  if (to !== null) history.replaceState(null, "", to);
  else if (location.hash.startsWith("#/"))
    history.replaceState(null, "", location.pathname + location.search);
}

/** Reads the one-time token from the fragment and removes it from the address bar and history entry. */
function takeFragmentToken() {
  const token = tokenFromHash(location.hash);
  if (location.hash !== "") history.replaceState(null, "", location.pathname + location.search);
  return token;
}

async function sessionOrNull() {
  if (state.user) return state.user;
  try {
    const me = await api("GET", "/api/me", undefined, {}, { quiet: true });
    state.user = me.user;
    state.orgs = me.orgs;
    state.mfaEnabled = me.mfaEnabled === true;
    return state.user;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

/** Where to go after signing in: the safe "return to" value from the address, else the dashboard. */
function afterSignIn() {
  const back = safeReturnTo(new URLSearchParams(location.search).get("return_to"));
  go(back ?? "/dashboard", { replace: true });
}

function notFoundPage() {
  mount(
    h(
      "section",
      { class: "card auth" },
      h("h1", {}, "This page does not exist"),
      h("p", { class: "muted" }, "The address may be mistyped, or the page may have moved."),
      h("p", {}, link("/", "Go to the Gatekeeper dashboard")),
    ),
  );
}

async function router() {
  upgradeOldLink();
  const path = location.pathname;
  const kind = routeKind(path);
  setTitle(path);
  try {
    if (kind === null) return notFoundPage();
    if (kind === "public") {
      if (path === "/reset-password") return resetPage(takeFragmentToken());
      if (path === "/verify-email") return await verifyPage(takeFragmentToken());
      const user = await sessionOrNull();
      // A real account that is already signed in has nothing to do on these screens.
      if (user !== null && !user.guest && ["/", "/sign-in", "/sign-up", "/demo"].includes(path))
        return go("/dashboard", { replace: true });
      if (path === "/demo") return await tryPage();
      if (path === "/") {
        if (user !== null) return go("/dashboard", { replace: true });
        return welcomePage(await demoIsOn());
      }
      if (path === "/sign-in" || path === "/sign-up")
        return authPage(path === "/sign-up" ? "signup" : "login", await demoIsOn());
      if (path === "/forgot-password") return forgotPage();
    }
    // Everything below needs a session. A visitor without one is sent to sign in and comes back here.
    if ((await sessionOrNull()) === null) return go(signInPath(path), { replace: true });
    await loadProjects();
    const parts = path.split("/").filter(Boolean);
    if (path === "/account/security") {
      if (state.user.guest) return go("/dashboard", { replace: true });
      return await securityPage();
    }
    if (parts[0] === "orgs" && parts[1] && parts[2] === "projects" && parts[3])
      return await projectPage(parts[1], parts[3], parts[4] ?? "");
    if (parts[0] === "orgs" && parts[1] && (parts[2] === "members" || parts[2] === "audit"))
      return await orgSectionPage(parts[1], parts[2]);
    if (parts[0] === "orgs" && parts[1]) return await orgPage(parts[1]);
    if (path === "/dashboard") {
      const pick = currentProject();
      if (pick !== undefined) return await projectPage(pick.orgId, pick.id);
    }
    return await orgsPage();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    mount(errorNotice(error), link("/dashboard", "Back to start"));
  }
}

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
