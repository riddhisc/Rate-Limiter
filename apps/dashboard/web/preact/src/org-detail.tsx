import { api, type AuditEntry, type Member, type OrgProject } from "/app/api.js";
import { slugify } from "/app/dom.js";
import { go } from "/app/router.js";
import { signedIn, type Org } from "/app/state.js";
import { projectPath } from "/paths.js";
import { useState } from "preact/hooks";
import { Field, Notice, renderError, type NoticeState } from "./components.js";
import { AuditCard, Crumbs, DataTable, MembersCard } from "./org-sections.js";

export function OrgScreen({
  org,
  role,
  projects,
  members,
  entries,
}: {
  readonly org: Org;
  readonly role: string;
  readonly projects: readonly OrgProject[];
  readonly members: readonly Member[] | null;
  readonly entries: readonly AuditEntry[] | null;
}) {
  const canWrite = role !== "viewer";
  const isOwner = role === "owner";
  const isGuest = signedIn().guest !== undefined;
  const base = `/api/orgs/${org.id}`;
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [edited, setEdited] = useState(false);
  const [slot, setSlot] = useState<NoticeState | null>(null);

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setSlot(null);
    try {
      const out = (await api("POST", `${base}/projects`, { name, slug })) as {
        project: OrgProject;
      };
      go(projectPath(org.id, out.project.id));
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <>
      <Crumbs items={[<a href="/orgs">Organizations</a>, org.name]} />
      <h1>{org.name}</h1>
      <p class="muted">
        {"Your role: "}
        <span class="pill">{role}</span>
      </p>
      <section class="card">
        <h2>Projects</h2>
        <DataTable
          headers={["Name", "Slug", "If Gatekeeper is unreachable"]}
          rows={projects.map((p) => [
            <a href={projectPath(org.id, p.id)}>{p.name}</a>,
            <code>{p.slug}</code>,
            p.failMode === "open" ? "let requests through" : "block requests",
          ])}
          emptyText="No projects yet."
        />
        {canWrite ? (
          <form onSubmit={(event) => void onSubmit(event)}>
            <h2>New project</h2>
            <div class="row">
              <Field label="Name">
                <input
                  required
                  maxLength={120}
                  value={name}
                  onInput={(event) => {
                    const next = event.currentTarget.value;
                    setName(next);
                    if (!edited) setSlug(slugify(next));
                  }}
                />
              </Field>
              <Field label="Slug">
                <input
                  required
                  pattern="[A-Za-z0-9_\-]{1,64}"
                  value={slug}
                  onInput={(event) => {
                    setEdited(true);
                    setSlug(event.currentTarget.value);
                  }}
                />
              </Field>
            </div>
            <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
            <div class="actions">
              <button type="submit" class="primary">
                Create project
              </button>
            </div>
          </form>
        ) : (
          <p class="muted">Viewers can look but not change things.</p>
        )}
      </section>
      {canWrite && members !== null ? (
        <section class="card">
          <MembersCard orgId={org.id} isOwner={isOwner} members={members} />
        </section>
      ) : null}
      {canWrite && entries !== null ? (
        <section class="card">
          <AuditCard entries={entries} />
        </section>
      ) : null}
      {!isGuest ? (
        <p class="muted">
          {"Your user ID (share it so an owner can add you): "}
          <code>{signedIn().id}</code>
        </p>
      ) : null}
    </>
  );
}
