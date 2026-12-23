import { ApiError } from "/app/api.js";
import type { ComponentChildren, TargetedInputEvent } from "preact";
import { useState } from "preact/hooks";

export interface NoticeState {
  readonly kind: "ok" | "error";
  readonly content: ComponentChildren;
}

export function Notice({
  kind,
  children,
}: {
  readonly kind: "ok" | "warn" | "error";
  readonly children: ComponentChildren;
}) {
  return (
    <div class={`notice ${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}

/** Matches errorNotice() in dom.ts, including field issues. */
export function renderError(error: unknown): ComponentChildren {
  if (!(error instanceof ApiError)) {
    return error instanceof Error ? error.message : "Something went wrong";
  }
  if (error.issues.length === 0) return error.message;
  return (
    <>
      {error.message}
      <ul>
        {error.issues.map((issue, idx) => (
          <li key={idx}>{`${issue.path === "" ? "request" : issue.path}: ${issue.message}`}</li>
        ))}
      </ul>
    </>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly children: ComponentChildren;
}) {
  return (
    <div>
      <label>
        {label}
        {hint !== undefined ? <span class="hint">{` ${hint}`}</span> : null}
      </label>
      {children}
    </div>
  );
}

export function PasswordInput({
  value,
  onInput,
  autocomplete,
  minLength,
}: {
  readonly value: string;
  readonly onInput: (next: string) => void;
  readonly autocomplete: "current-password" | "new-password";
  readonly minLength: number;
}) {
  const [show, setShow] = useState(false);
  const common = {
    autocomplete,
    required: true,
    minLength,
    value,
    onInput: (event: TargetedInputEvent<HTMLInputElement>) => {
      onInput(event.currentTarget.value);
    },
  };
  return (
    <div class="pw">
      {show ? <input type="text" {...common} /> : <input type="password" {...common} />}
      <button
        type="button"
        class="reveal"
        aria-pressed={show ? "true" : "false"}
        onClick={() => setShow((prev) => !prev)}
      >
        {show ? "Hide" : "Show"}
      </button>
    </div>
  );
}
