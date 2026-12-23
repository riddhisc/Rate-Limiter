// Guest sessions (ADR-022) and the screens that offer them.
import { projectPath } from "/paths.js";
import { ApiError, api } from "./api.js";
import { loadMe } from "./auth.js";
import { SITE_URL } from "./config.js";
import { external, h, link, minutesText, notice } from "./dom.js";
import { mount } from "./layout.js";
import { go } from "./router.js";
import { state } from "./state.js";

/** GET /api/demo: whether guest sessions are on, and what one gets. */
interface DemoInfo {
  enabled?: boolean;
  limits?: {
    projects: number;
    rules: number;
    keys: number;
    listEntries: number;
    maxWindowMinutes: number;
    startsPerHour: number;
    sampleRules: number;
    minutes: number;
  };
}

/** Starts a guest session and opens the sample project. Shows why, when it cannot. */
async function startGuestSession(slot: HTMLElement, trigger: HTMLButtonElement): Promise<void> {
  trigger.disabled = true;
  slot.replaceChildren();
  try {
    const out = (await api("POST", "/api/demo/start", {})) as {
      org: { id: string };
      project: { id: string };
    };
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
async function loadDemoInfo(): Promise<DemoInfo | null> {
  try {
    return (await api("GET", "/api/demo", undefined, {}, { quiet: true })) as DemoInfo;
  } catch {
    return null; // the page still explains the demo, just without numbers
  }
}

/** False only when the server says guest sessions are off; if it cannot be asked, the offer stays. */
export async function demoIsOn(): Promise<boolean> {
  const info = await loadDemoInfo();
  return info === null || info.enabled !== false;
}

/** The demo screen. The site links here, so a click (not a page load) makes the session. */
export async function tryPage(): Promise<void> {
  const info = await loadDemoInfo();
  const limits = info?.limits;
  const slot = h("div");
  const go_ = h("button", { type: "button", class: "primary big" }, "Open the demo workspace");
  go_.addEventListener("click", () => {
    void startGuestSession(slot, go_);
  });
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

export function welcomePage(demoOn: boolean): void {
  const step = (n: number, title: string, text: string): HTMLLIElement =>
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
