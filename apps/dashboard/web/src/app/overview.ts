// A project's overview page and its activity card.
import { projectPath } from "/paths.js";
import { api } from "./api.js";
import { loadMe } from "./auth.js";
import { API_URL } from "./config.js";
import { button, crumbs, h, link, notice, table, when } from "./dom.js";
import { mount } from "./layout.js";
import { listsSection } from "./lists.js";
import { auditSection, membersSection, roleIn, type AuditEntry, type OrgProject } from "./orgs.js";
import { go } from "./router.js";
import { describeRule, rulesSection, type RuleSpec } from "./rules.js";
import { keysSection, settingsSection } from "./settings.js";
import { signedIn, state, type Org } from "./state.js";

interface Rule {
  key: string;
  spec: RuleSpec;
}

interface ApiKey {
  prefix: string;
  status: string;
}

interface Lists {
  allowlist: unknown[];
  denylist: unknown[];
}

export async function projectPage(orgId: string, projectId: string, section = ""): Promise<void> {
  await loadMe();
  const org = state.orgs.find((o) => o.id === orgId);
  if (!org) {
    mount(notice("error", "Organization not found"), link("/orgs", "Back"));
    return;
  }
  const role = await roleIn(orgId);
  const canWrite = role !== "viewer";
  const base = `/api/orgs/${orgId}/projects/${projectId}`;
  const { project } = (await api("GET", base)) as { project: OrgProject };
  const head = [
    crumbs(link("/orgs", "Organizations"), link(`/orgs/${orgId}`, org.name), project.name),
    h("h1", {}, project.name),
  ];
  if (section === "") {
    await overviewPage(orgId, org, project, role, base);
    return;
  }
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
export async function orgSectionPage(orgId: string, which: "members" | "audit"): Promise<void> {
  await loadMe();
  const org = state.orgs.find((o) => o.id === orgId);
  if (!org) {
    mount(notice("error", "Organization not found"), link("/orgs", "Back"));
    return;
  }
  if (signedIn().guest) {
    go("/dashboard", { replace: true });
    return;
  }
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
      mount(...head, notice("warn", "Only owners and admins can see members."));
    else mount(...head, await membersSection(orgId, role === "owner"));
    return;
  }
  if (role === "viewer")
    mount(...head, notice("warn", "Only owners and admins can see the audit log."));
  else mount(...head, await auditSection(orgId));
}

/** The command a person runs to ask Gatekeeper about one request. The key is a placeholder, never a real key. */
function curlCommand(): string {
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
function activityCard(keys: ApiKey[]): HTMLElement {
  const command = curlCommand();
  const copied = h("span", { class: "muted", role: "status" });
  const active = keys.find((k) => k.status === "active");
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
    active !== undefined
      ? h(
          "p",
          { class: "muted" },
          "Put one of this project's keys in place of YOUR_API_KEY. It starts with ",
          h("code", {}, `${active.prefix}…`),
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

const stat = (label: string, value: number, detail: string, href: string): HTMLAnchorElement =>
  h(
    "a",
    { class: "stat", href },
    h("span", { class: "stat-label" }, label),
    h("b", { class: "stat-value" }, String(value)),
    h("span", { class: "muted" }, detail),
  );

/** The project's home: what is set up, what changed lately and how to try it. Everything comes from the server. */
async function overviewPage(
  orgId: string,
  org: Org,
  project: OrgProject,
  role: string,
  base: string,
): Promise<void> {
  const [{ rules }, { keys }, lists, audit] = (await Promise.all([
    api("GET", `${base}/rules`),
    api("GET", `${base}/keys`),
    api("GET", `${base}/lists`),
    // A person who may not read the audit log still gets the rest of the screen.
    api("GET", `/api/orgs/${orgId}/audit?limit=5`).catch(() => ({ entries: null })),
  ])) as [{ rules: Rule[] }, { keys: ApiKey[] }, Lists, { entries: AuditEntry[] | null }];
  const guest = signedIn().guest !== undefined;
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
