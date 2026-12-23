import { type AuditEntry, type Member } from "/app/api.js";
import { type Org } from "/app/state.js";
import { Notice } from "./components.js";
import { AuditCard, Crumbs, MembersCard } from "./org-sections.js";

export function OrgSectionScreen({
  orgId,
  org,
  which,
  role,
  members,
  entries,
}: {
  readonly orgId: string;
  readonly org: Org;
  readonly which: "members" | "audit";
  readonly role: string;
  readonly members: readonly Member[] | null;
  readonly entries: readonly AuditEntry[] | null;
}) {
  const heading = which === "members" ? "Members" : "Audit log";
  return (
    <>
      <Crumbs
        items={[
          <a href="/orgs">Organizations</a>,
          <a href={`/orgs/${orgId}`}>{org.name}</a>,
          heading,
        ]}
      />
      <h1>{heading}</h1>
      {which === "members" ? (
        role === "viewer" ? (
          <Notice kind="warn">Only owners and admins can see members.</Notice>
        ) : members !== null ? (
          <section class="card">
            <MembersCard orgId={orgId} isOwner={role === "owner"} members={members} />
          </section>
        ) : null
      ) : role === "viewer" ? (
        <Notice kind="warn">Only owners and admins can see the audit log.</Notice>
      ) : entries !== null ? (
        <section class="card">
          <AuditCard entries={entries} />
        </section>
      ) : null}
    </>
  );
}
