// Organizations: the list, one organization, its members and its audit log.
import { projectPath } from "/paths.js";
import { ApiError, api } from "./api.js";
import { loadMe } from "./auth.js";
import { attempt, button, crumbs, field, h, link, notice, slugify, table, when } from "./dom.js";
import { mount } from "./layout.js";
import { go, router } from "./router.js";
import { PRESETS } from "./rules.js";
import { state, type Org, type User } from "./state.js";

/** A project as the API lists it under an organization. */
interface OrgProject {
  id: string;
  name: string;
  slug: string;
  failMode: "open" | "closed";
}

interface Member {
  userId: string;
  role: string;
}

interface AuditEntry {
  at: number;
  actorId: string;
  action: string;
  targetType: string;
  targetId: string;
}

/** These screens are only reached through the router once a session is known to exist. */
function signedIn(): User {
  if (state.user === null) throw new Error("no session");
  return state.user;
}

export async function orgsPage(): Promise<void> {
  await loadMe();
  if (signedIn().guest && state.orgs[0]) {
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
          onsubmit: async (event: Event) => {
            event.preventDefault();
            const out = await attempt(slot, async () => {
              const body = { name: name.value, slug: slug.value };
              return (await api("POST", "/api/orgs", body)) as { org: Org };
            });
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
async function createSample(): Promise<string> {
  const suffix = Math.random().toString(36).slice(2, 7);
  const { org } = (await api("POST", "/api/orgs", {
    name: "Sample organization",
    slug: `sample-${suffix}`,
  })) as { org: Org };
  const { project } = (await api("POST", `/api/orgs/${org.id}/projects`, {
    name: "Sample app",
    slug: "sample-app",
  })) as { project: OrgProject };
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

export async function roleIn(orgId: string): Promise<string> {
  const known = state.roles.get(orgId);
  if (known !== undefined) return known;
  let role = "viewer";
  try {
    const { members } = (await api("GET", `/api/orgs/${orgId}/members`)) as { members: Member[] };
    role = members.find((m) => m.userId === signedIn().id)?.role ?? "viewer";
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 403) throw error;
  }
  state.roles.set(orgId, role);
  return role;
}

export async function orgPage(orgId: string): Promise<void> {
  await loadMe();
  const org = state.orgs.find((o) => o.id === orgId);
  if (!org) {
    mount(notice("error", "Organization not found"), link("/dashboard", "Back"));
    return;
  }
  const role = await roleIn(orgId);
  const canWrite = role !== "viewer";
  const isOwner = role === "owner";
  const base = `/api/orgs/${orgId}`;
  const { projects } = (await api("GET", `${base}/projects`)) as { projects: OrgProject[] };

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
              onsubmit: async (event: Event) => {
                event.preventDefault();
                const out = await attempt(createSlot, async () => {
                  const body = { name: pName.value, slug: pSlug.value };
                  return (await api("POST", `${base}/projects`, body)) as { project: OrgProject };
                });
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
  if (canWrite && signedIn().guest) sections.push(await auditSection(orgId));
  else if (canWrite) sections.push(await membersSection(orgId, isOwner), await auditSection(orgId));
  if (!signedIn().guest)
    sections.push(
      h(
        "p",
        { class: "muted" },
        "Your user ID (share it so an owner can add you): ",
        h("code", {}, signedIn().id),
      ),
    );
  mount(sections);
}

export async function membersSection(orgId: string, isOwner: boolean): Promise<HTMLElement> {
  const base = `/api/orgs/${orgId}/members`;
  const { members } = (await api("GET", base)) as { members: Member[] };
  const slot = h("div");
  const userId = h("input", { placeholder: "User ID", required: true });
  const role = h(
    "select",
    {},
    ["viewer", "admin", "owner"].map((r) => h("option", { value: r }, r)),
  );
  const reload = (): void => {
    void router();
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Members"),
    table(
      ["User ID", "Role", ""],
      members.map((m) => [
        h("code", {}, m.userId),
        m.role,
        isOwner && m.userId !== signedIn().id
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
            onsubmit: async (event: Event) => {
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

export async function auditSection(orgId: string): Promise<HTMLElement> {
  const { entries } = (await api("GET", `/api/orgs/${orgId}/audit?limit=25`)) as {
    entries: AuditEntry[];
  };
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
