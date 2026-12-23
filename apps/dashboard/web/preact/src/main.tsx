import { api, loadMe, roleIn, type AuditEntry, type Member, type OrgProject } from "/app/api.js";
import { link, notice } from "/app/dom.js";
import { mount, registerPreactHost } from "/app/layout.js";
import { go } from "/app/router.js";
import { signedIn, state } from "/app/state.js";
import { render, type VNode } from "preact";
import { AuthScreen } from "./auth.js";
import { OrgScreen } from "./org-detail.js";
import { AuditCard, MembersCard } from "./org-sections.js";
import { OrgsScreen } from "./orgs.js";
import { ForgotScreen, ResetScreen, VerifyScreen } from "./recovery.js";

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

export async function membersSection(orgId: string, isOwner: boolean): Promise<HTMLElement> {
  const { members } = (await api("GET", `/api/orgs/${orgId}/members`)) as { members: Member[] };
  return renderCard(<MembersCard key={orgId} orgId={orgId} isOwner={isOwner} members={members} />);
}

export async function auditSection(orgId: string): Promise<HTMLElement> {
  const { entries } = (await api("GET", `/api/orgs/${orgId}/audit?limit=25`)) as {
    entries: AuditEntry[];
  };
  return renderCard(<AuditCard key={orgId} entries={entries} />);
}
