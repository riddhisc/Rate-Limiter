import { api } from "/app/api.js";
import { useState } from "preact/hooks";
import { Field, Notice, renderError, type NoticeState } from "./components.js";

/** `type` is not checked here: the server refuses the ones it does not know, naming the line. */
export interface ListEntry {
  type: string;
  value: string;
}

export interface ListsData {
  allowlist: ListEntry[];
  denylist: ListEntry[];
}

const toLines = (entries: readonly ListEntry[]): string =>
  entries.map((e) => `${e.type} ${e.value}`).join("\n");

function fromLines(text: string): ListEntry[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [type = "", ...rest] = line.split(/\s+/);
      return { type, value: rest.join(" ") };
    });
}

export function ListsCard({
  base,
  canWrite,
  initial,
}: {
  readonly base: string;
  readonly canWrite: boolean;
  readonly initial: ListsData;
}) {
  const [allow, setAllow] = useState(toLines(initial.allowlist));
  const [deny, setDeny] = useState(toLines(initial.denylist));
  const [slot, setSlot] = useState<NoticeState | null>(null);

  const onSave = async (): Promise<void> => {
    setSlot(null);
    try {
      await api("PUT", `${base}/lists`, {
        allowlist: fromLines(allow),
        denylist: fromLines(deny),
      });
      setSlot({ kind: "ok", content: "Saved." });
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <>
      <h2>Allow and deny lists</h2>
      <p class="muted">
        {"One entry per line: "}
        <code>ip</code>
        {", "}
        <code>api_key</code>
        {" or "}
        <code>user</code>
        {
          " followed by the value. IPs may be ranges like 10.0.0.0/8. A denied client is always blocked; an allowed one skips the rules."
        }
      </p>
      <div class="row">
        <Field label="Always allow">
          <textarea
            value={allow}
            disabled={!canWrite}
            placeholder="ip 203.0.113.0/24"
            onInput={(event) => setAllow(event.currentTarget.value)}
          />
        </Field>
        <Field label="Always block">
          <textarea
            value={deny}
            disabled={!canWrite}
            placeholder="ip 198.51.100.7"
            onInput={(event) => setDeny(event.currentTarget.value)}
          />
        </Field>
      </div>
      <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
      {canWrite ? (
        <div class="actions">
          <button type="button" class="primary" onClick={() => void onSave()}>
            Save lists
          </button>
        </div>
      ) : null}
    </>
  );
}
