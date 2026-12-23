// The header, project switcher, user menu and the frame every signed-in screen sits in.
import { projectPath } from "/paths.js";
import { api } from "./api.js";
import { SITE_URL } from "./config.js";
import { button, h, icon, link, setTheme, timeLeft, type Child } from "./dom.js";
import { go } from "./router.js";
import { root, signedIn as currentUser, state, ui, type Project } from "./state.js";

/** Which organization, project and screen an address names; "" where it names none. */
export interface Place {
  org: string;
  project: string;
  section: string;
}

/** The banner every guest screen carries, with a live countdown and the way to a real account. */
function guestBanner(): HTMLDivElement | null {
  if (!state.user?.guest) return null;
  const left = h("b", {}, timeLeft(state.user.guest.expiresAt));
  ui.guestTimer = setInterval(() => {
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

/** Where the person is: which organization and project the address names, and which screen. */
export function where(pathname = location.pathname): Place {
  const parts = pathname.split("/").filter(Boolean);
  const org = parts[0] === "orgs" ? (parts[1] ?? "") : "";
  const project = org !== "" && parts[2] === "projects" ? (parts[3] ?? "") : "";
  const section = project !== "" ? (parts[4] ?? "") : (parts[2] ?? "");
  return { org, project, section };
}

/** Every project of every organization the person belongs to, for the switcher. */
export async function loadProjects(): Promise<void> {
  const lists = await Promise.all(
    state.orgs.slice(0, 10).map(async (org) => {
      try {
        const { projects } = (await api("GET", `/api/orgs/${org.id}/projects`)) as {
          projects: { id: string; name: string }[];
        };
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
export function currentProject(): Project | undefined {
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
function sectionLinks(): [string, string][] {
  const pick = currentProject();
  const org = pick?.orgId ?? state.orgs[0]?.id;
  const guest = currentUser().guest !== undefined;
  const items: [string, string][] = [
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

function switcher(): HTMLDivElement | null {
  if (state.projects.length === 0) return null;
  const pick = currentProject();
  const select = h("select", { id: "projectSwitch", "aria-label": "Switch project" });
  const orgs = new Map<string, Project[]>();
  for (const p of state.projects) {
    const list = orgs.get(p.orgId);
    if (list === undefined) orgs.set(p.orgId, [p]);
    else list.push(p);
  }
  for (const [orgId, list] of orgs) {
    select.append(
      h(
        "optgroup",
        { label: list[0]?.orgName },
        list.map((p) => {
          const option = h("option", { value: `${orgId}/${p.id}` }, p.name);
          option.selected = p === pick;
          return option;
        }),
      ),
    );
  }
  select.addEventListener("change", () => {
    // every option's value is "<organization>/<project>"
    const [orgId = "", projectId = ""] = select.value.split("/");
    const section = where().project === "" ? "" : where().section;
    go(projectPath(orgId, projectId, ["rules", "keys", "lists"].includes(section) ? section : ""));
  });
  return h("div", { class: "switcher" }, select);
}

/** The account menu: who is signed in, account security and sign out. A plain details element, so it works from the keyboard. */
function userMenu(): HTMLDetailsElement {
  const guest = currentUser().guest !== undefined;
  const label = guest ? "Guest" : currentUser().email;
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
  const close = (): void => {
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

function appHeader(): HTMLElement {
  const header = h("header", { class: "top app-bar" });
  const signedIn = state.user !== null;
  const logo = h("span", { class: "logo" });
  const shield = icon("", ["M12 3l7 2.6v5.4c0 4.4-3 7.7-7 9-4-1.3-7-4.6-7-9V5.6z"]);
  shield.setAttribute("stroke", "#fff");
  logo.append(shield);
  const links = h("nav", { class: "links", id: "navLinks", "aria-label": "Main" });
  if (signedIn) {
    const here = location.pathname;
    // append() would write a null out as the word "null", and there is no switcher without a project
    const projects = switcher();
    if (projects !== null) links.append(projects);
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

const preactHosts = new Map<HTMLElement, () => void>();

/** Tracks a Preact host so mount() unmounts it once it leaves #app. */
export function registerPreactHost(host: HTMLElement, unmount: () => void): void {
  preactHosts.set(host, unmount);
}

export function mount(...nodes: Child[]): void {
  const before: HTMLElement[] = [];
  for (const host of preactHosts.keys()) {
    if (root.contains(host)) before.push(host);
  }
  if (ui.guestTimer !== null) clearInterval(ui.guestTimer);
  ui.guestTimer = null;
  const header = appHeader();
  // replaceChildren turns a null into the text "null", so leave out the banner when there is none.
  const screen = [
    h("a", { class: "skip", href: "#main" }, "Skip to content"),
    header,
    guestBanner(),
    h("main", { id: "main", tabindex: "-1" }, state.user ? [verifyBanner(), nodes] : nodes),
  ];
  root.replaceChildren(...screen.filter((node) => node !== null));
  for (const host of before) {
    if (!root.contains(host)) {
      const unmount = preactHosts.get(host);
      preactHosts.delete(host);
      unmount?.();
    }
  }
  if (ui.moveFocus) {
    ui.moveFocus = false;
    document.getElementById("main")?.focus({ preventScroll: true });
  }
}

/** Shown to a signed-in user whose email address is not confirmed yet. */
function verifyBanner(): HTMLDivElement | null {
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
