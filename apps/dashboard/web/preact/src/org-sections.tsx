import { api, type AuditEntry, type Member } from "/app/api.js";
import { when } from "/app/dom.js";
import { router } from "/app/router.js";
import { signedIn } from "/app/state.js";
import { useState } from "preact/hooks";
import { Field, Notice, renderError, type NoticeState } from "./components.js";

export function Crumbs({ items }: { readonly items: readonly preact.ComponentChildren[] }) {
  return (
    <div class="crumbs">
      {items.map((item, idx) => (
        <>
          {idx > 0 ? " / " : null}
          {item}
        </>
      ))}
    </div>
  );
}

export function DataTable({
  headers,
  rows,
  emptyText,
}: {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly preact.ComponentChildren[])[];
  readonly emptyText: string;
}) {
  if (rows.length === 0) return <p class="empty">{emptyText}</p>;
  return (
    <table>
      <thead>
        <tr>
          {headers.map((header) => (
            <th>{header}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((cells) => (
          <tr>
            {cells.map((cell) => (
              <td>{cell}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function MembersCard({
  orgId,
  isOwner,
  members,
}: {
  readonly orgId: string;
  readonly isOwner: boolean;
  readonly members: readonly Member[];
}) {
  const base = `/api/orgs/${orgId}/members`;
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState("viewer");
  const [slot, setSlot] = useState<NoticeState | null>(null);

  const removeMember = async (id: string): Promise<void> => {
    setSlot(null);
    try {
      await api("DELETE", `${base}/${encodeURIComponent(id)}`);
      void router();
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setSlot(null);
    try {
      await api("PUT", `${base}/${encodeURIComponent(userId.trim())}`, { role });
      void router();
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <>
      <h2>Members</h2>
      <DataTable
        headers={["User ID", "Role", ""]}
        rows={members.map((m) => [
          <code>{m.userId}</code>,
          m.role,
          isOwner && m.userId !== signedIn().id ? (
            <button type="button" class="danger" onClick={() => void removeMember(m.userId)}>
              Remove
            </button>
          ) : null,
        ])}
        emptyText="No members."
      />
      <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
      {isOwner ? (
        <form onSubmit={(event) => void onSubmit(event)}>
          <div class="row">
            <Field label="Add or change a member">
              <input
                placeholder="User ID"
                required
                value={userId}
                onInput={(event) => setUserId(event.currentTarget.value)}
              />
            </Field>
            <Field label="Role">
              <select value={role} onChange={(event) => setRole(event.currentTarget.value)}>
                {["viewer", "admin", "owner"].map((r) => (
                  <option value={r}>{r}</option>
                ))}
              </select>
            </Field>
          </div>
          <div class="actions">
            <button type="submit">Save member</button>
          </div>
        </form>
      ) : null}
    </>
  );
}

export function AuditCard({ entries }: { readonly entries: readonly AuditEntry[] }) {
  return (
    <>
      <h2>Recent changes</h2>
      <DataTable
        headers={["When", "Who", "What", "Target"]}
        rows={entries.map((entry) => [
          when(entry.at),
          <code>{entry.actorId.slice(0, 8)}</code>,
          entry.action,
          `${entry.targetType} ${entry.targetId.slice(0, 8)}`,
        ])}
        emptyText="Nothing yet."
      />
    </>
  );
}
