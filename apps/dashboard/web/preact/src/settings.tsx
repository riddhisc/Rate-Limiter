import { api, type OrgProject } from "/app/api.js";
import { when } from "/app/dom.js";
import { go, router } from "/app/router.js";
import { useState } from "preact/hooks";
import { Field, Notice, renderError, type NoticeState } from "./components.js";
import { DataTable } from "./org-sections.js";

export interface ApiKey {
  id: string;
  prefix: string;
  label: string;
  status: string;
  rotatingUntil?: number;
}

/** A new key: the only time the server sends the secret itself. */
interface IssuedKey {
  key: string;
}

interface SecretState {
  readonly title: string;
  readonly key: string;
}

export function SettingsCard({
  orgId,
  project,
  role,
  base,
}: {
  readonly orgId: string;
  readonly project: OrgProject;
  readonly role: string;
  readonly base: string;
}) {
  const [name, setName] = useState(project.name);
  const [failMode, setFailMode] = useState<"open" | "closed">(project.failMode);
  const [depth, setDepth] = useState(String(project.trustedProxyDepth));
  const [slot, setSlot] = useState<NoticeState | null>(null);
  const isViewer = role === "viewer";

  const onSave = async (): Promise<void> => {
    setSlot(null);
    try {
      await api("PATCH", base, {
        name,
        failMode,
        trustedProxyDepth: Number(depth),
      });
      setSlot({ kind: "ok", content: "Saved. The change reaches the API within seconds." });
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  const onDelete = async (): Promise<void> => {
    if (!confirm(`Delete ${project.name}? Its keys stop working immediately.`)) return;
    setSlot(null);
    try {
      await api("DELETE", base);
      go(`/orgs/${orgId}`);
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <>
      <h2>Settings</h2>
      <p class="muted">
        {"Project ID: "}
        <code>{project.id}</code>
        {" · config version "}
        {String(project.configVersion)}
      </p>
      <div class="row">
        <Field label="Name">
          <input
            value={name}
            disabled={isViewer}
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </Field>
        <Field label="When Gatekeeper cannot decide">
          <select
            value={failMode}
            disabled={isViewer}
            onChange={(event) =>
              setFailMode(event.currentTarget.value === "closed" ? "closed" : "open")
            }
          >
            <option value="open">Let requests through (fail open)</option>
            <option value="closed">Block requests (fail closed)</option>
          </select>
        </Field>
        <Field label="Proxies in front of your app" hint="(for client IP detection)">
          <input
            type="number"
            min={0}
            max={10}
            value={depth}
            disabled={isViewer}
            onInput={(event) => setDepth(event.currentTarget.value)}
          />
        </Field>
      </div>
      <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
      {isViewer ? null : (
        <div class="actions">
          <button type="button" class="primary" onClick={() => void onSave()}>
            Save settings
          </button>
          {role === "owner" ? (
            <button type="button" class="danger" onClick={() => void onDelete()}>
              Delete project
            </button>
          ) : null}
        </div>
      )}
    </>
  );
}

export function KeysCard({
  base,
  canWrite,
  keys,
}: {
  readonly base: string;
  readonly canWrite: boolean;
  readonly keys: readonly ApiKey[];
}) {
  const [label, setLabel] = useState("");
  const [slot, setSlot] = useState<NoticeState | null>(null);
  // Kept only in component memory so the secret disappears on unmount/navigation.
  const [secret, setSecret] = useState<SecretState | null>(null);
  const [copyStatus, setCopyStatus] = useState("");

  const showSecret = (title: string, key: string): void => {
    setSecret({ title, key });
    setCopyStatus("");
  };

  const copySecret = async (key: string): Promise<void> => {
    // Refused by the browser, or no clipboard at all (plain http): say so, because the key
    // cannot be shown again.
    try {
      await navigator.clipboard.writeText(key);
      setCopyStatus(" Copied.");
    } catch {
      setCopyStatus(" Could not copy: select the key and copy it by hand.");
    }
  };

  const onRotate = async (id: string): Promise<void> => {
    setSlot(null);
    try {
      const out = (await api("POST", `${base}/keys/${id}/rotate`)) as IssuedKey & {
        oldKeyValidUntil: number;
      };
      showSecret("New key", out.key);
      setSlot({
        kind: "ok",
        content: `The old key keeps working until ${when(out.oldKeyValidUntil)}.`,
      });
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  const onRevoke = async (id: string): Promise<void> => {
    if (!confirm("Revoke this key? Anything using it stops being protected.")) return;
    setSlot(null);
    try {
      await api("POST", `${base}/keys/${id}/revoke`);
      void router();
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  const onCreate = async (): Promise<void> => {
    setSlot(null);
    try {
      const out = (await api("POST", `${base}/keys`, { label, scopes: ["check"] })) as IssuedKey;
      showSecret("Your new key", out.key);
      setLabel("");
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <>
      <h2>API keys</h2>
      <div>
        {secret !== null ? (
          <Notice kind="warn">
            <strong>{secret.title}</strong>
            <p>Copy it now. It is shown once and cannot be retrieved later.</p>
            <div class="secret mono">{secret.key}</div>
            <div class="actions">
              <button type="button" onClick={() => void copySecret(secret.key)}>
                Copy
              </button>
              <span class="muted" role="status">
                {copyStatus}
              </span>
            </div>
          </Notice>
        ) : null}
      </div>
      <DataTable
        headers={["Key", "Label", "Status", ""]}
        rows={keys.map((k) => [
          <code>{`${k.prefix}…`}</code>,
          k.label || <span class="muted">(none)</span>,
          k.status === "active" && k.rotatingUntil
            ? `rotating until ${when(k.rotatingUntil)}`
            : k.status,
          canWrite && k.status === "active" ? (
            <span>
              <button type="button" class="link" onClick={() => void onRotate(k.id)}>
                Rotate
              </button>
              <button type="button" class="link" onClick={() => void onRevoke(k.id)}>
                Revoke
              </button>
            </span>
          ) : null,
        ])}
        emptyText="No keys yet."
      />
      <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
      {canWrite ? (
        <div>
          <div class="row">
            <Field label="Label">
              <input
                placeholder="for example: production"
                value={label}
                onInput={(event) => setLabel(event.currentTarget.value)}
              />
            </Field>
          </div>
          <div class="actions">
            <button type="button" class="primary" onClick={() => void onCreate()}>
              Create key
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
