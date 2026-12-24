import { api, loadMe, roleIn, type AuditEntry, type Member, type OrgProject } from "/app/api.js";
import { link, notice } from "/app/dom.js";
import { mount, registerPreactHost } from "/app/layout.js";
import { go } from "/app/router.js";
import { type Rule } from "/app/rules.js";
import { signedIn, state, type Org } from "/app/state.js";
import { render, type VNode } from "preact";
import { AuthScreen } from "./auth.js";
import { ListsCard, type ListsData } from "./lists.js";
import { OrgScreen } from "./org-detail.js";
import { OrgSectionScreen } from "./org-section-page.js";
import { OrgsScreen } from "./orgs.js";
import { OverviewScreen, type OverviewKey, type OverviewLists } from "./overview.js";
import { ForgotScreen, ResetScreen, VerifyScreen } from "./recovery.js";
import { RulesCard } from "./rules.js";
import { SecurityScreen } from "./security.js";
import { KeysCard, SettingsCard, type ApiKey } from "./settings.js";

/** Mounts a Preact screen inside #app via layout.ts, unmounting it when it leaves #app. */
function mountPreact(view: VNode): void {
  const host = document.createElement("div");
  mount(host);
  render(view, host);
  registerPreactHost(host, () => render(null, host));
}

/** Renders a Preact card directly inside a <section class="card"> host with no extra wrapper. */
function renderCard(view: VNode): HTMLElement {
  const section = document.createElement("section");
  section.className = "card";
  render(view, section);
  registerPreactHost(section, () => render(null, section));
  return section;
}

export function authPage(mode: "login" | "signup", demoOn: boolean): void {
  mountPreact(<AuthScreen key={mode} mode={mode} demoOn={demoOn} />);
}

export function forgotPage(): void {
  mountPreact(<ForgotScreen />);
}

export function resetPage(token: string): void {
  mountPreact(<ResetScreen key={token} token={token} />);
}

export function verifyPage(token: string): void {
  mountPreact(<VerifyScreen key={token} token={token} />);
}

export async function orgsPage(): Promise<void> {
  await loadMe();
  if (signedIn().guest && state.orgs[0]) {
    go(`/orgs/${state.orgs[0].id}`, { replace: true });
    return;
  }
  mountPreact(<OrgsScreen orgs={state.orgs} />);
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
  const base = `/api/orgs/${orgId}`;
  const { projects } = (await api("GET", `${base}/projects`)) as { projects: OrgProject[] };
  let members: Member[] | null = null;
  let entries: AuditEntry[] | null = null;
  // Guests have no members to manage and nobody to invite (ADR-022).
  if (canWrite && signedIn().guest) {
    entries = ((await api("GET", `${base}/audit?limit=25`)) as { entries: AuditEntry[] }).entries;
  } else if (canWrite) {
    members = ((await api("GET", `${base}/members`)) as { members: Member[] }).members;
    entries = ((await api("GET", `${base}/audit?limit=25`)) as { entries: AuditEntry[] }).entries;
  }
  mountPreact(
    <OrgScreen
      key={orgId}
      org={org}
      role={role}
      projects={projects}
      members={members}
      entries={entries}
    />,
  );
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
  let members: Member[] | null = null;
  let entries: AuditEntry[] | null = null;
  if (which === "members" && role !== "viewer") {
    members = ((await api("GET", `/api/orgs/${orgId}/members`)) as { members: Member[] }).members;
  } else if (which === "audit" && role !== "viewer") {
    entries = ((await api("GET", `/api/orgs/${orgId}/audit?limit=25`)) as { entries: AuditEntry[] })
      .entries;
  }
  mountPreact(
    <OrgSectionScreen
      key={`${orgId}/${which}`}
      orgId={orgId}
      org={org}
      which={which}
      role={role}
      members={members}
      entries={entries}
    />,
  );
}

/** The project's home: what is set up, what changed lately and how to try it. Everything comes from the server. */
export async function overviewPage(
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
  ])) as [
    { rules: Rule[] },
    { keys: OverviewKey[] },
    OverviewLists,
    { entries: AuditEntry[] | null },
  ];
  mountPreact(
    <OverviewScreen
      key={`${orgId}/${project.id}`}
      orgId={orgId}
      org={org}
      project={project}
      role={role}
      rules={rules}
      keys={keys}
      lists={lists}
      auditEntries={audit.entries}
    />,
  );
}

export function settingsSection(
  orgId: string,
  project: OrgProject,
  role: string,
  base: string,
): HTMLElement {
  return renderCard(
    <SettingsCard key={project.id} orgId={orgId} project={project} role={role} base={base} />,
  );
}

export async function keysSection(base: string, canWrite: boolean): Promise<HTMLElement> {
  const { keys } = (await api("GET", `${base}/keys`)) as { keys: ApiKey[] };
  return renderCard(<KeysCard key={base} base={base} canWrite={canWrite} keys={keys} />);
}

export async function rulesSection(base: string, canWrite: boolean): Promise<HTMLElement> {
  const { rules } = (await api("GET", `${base}/rules`)) as { rules: Rule[] };
  return renderCard(<RulesCard key={base} base={base} canWrite={canWrite} rules={rules} />);
}

export async function listsSection(base: string, canWrite: boolean): Promise<HTMLElement> {
  const lists = (await api("GET", `${base}/lists`)) as ListsData;
  return renderCard(<ListsCard key={base} base={base} canWrite={canWrite} initial={lists} />);
}

export async function securityPage(): Promise<void> {
  await loadMe();
  mountPreact(<SecurityScreen initialEnabled={state.mfaEnabled} />);
}
