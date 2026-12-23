// Dispatches a project's sections; overview itself lives in Preact.
import { overviewPage } from "/preact.js";
import { api, loadMe, roleIn, type OrgProject } from "./api.js";
import { crumbs, h, link, notice } from "./dom.js";
import { mount } from "./layout.js";
import { listsSection } from "./lists.js";
import { rulesSection } from "./rules.js";
import { keysSection, settingsSection } from "./settings.js";
import { state } from "./state.js";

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
