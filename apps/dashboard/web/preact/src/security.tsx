import { api, loadMe } from "/app/api.js";
import { state } from "/app/state.js";
import { useState } from "preact/hooks";
import { Field, Notice, PasswordInput, renderError, type NoticeState } from "./components.js";

interface Setup {
  secret: string;
  otpauthUri: string;
}

interface Codes {
  recoveryCodes: string[];
}

type View =
  | { readonly kind: "off" }
  | { readonly kind: "on" }
  | { readonly kind: "setup"; readonly setup: Setup }
  | { readonly kind: "recovery"; readonly codes: readonly string[]; readonly intro: string };

function RecoveryView({
  codes,
  intro,
  onDone,
}: {
  readonly codes: readonly string[];
  readonly intro: string;
  readonly onDone: () => Promise<void>;
}) {
  const [copyStatus, setCopyStatus] = useState("");

  const copyCodes = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopyStatus(" Copied.");
    } catch {
      setCopyStatus(" Could not copy: select the codes and copy them by hand.");
    }
  };

  return (
    <section class="card">
      <h2>Your recovery codes</h2>
      <Notice kind="warn">
        <strong>{intro}</strong>
        <p>
          Each code works once if you lose your authenticator app. They are shown only now: save
          them somewhere safe.
        </p>
      </Notice>
      <ul class="secret mono">
        {codes.map((c) => (
          <li>{c}</li>
        ))}
      </ul>
      <div class="actions">
        <button type="button" onClick={() => void copyCodes()}>
          Copy
        </button>
        <span class="muted">{copyStatus}</span>
        <button type="button" class="primary" onClick={() => void onDone()}>
          I saved them
        </button>
      </div>
    </section>
  );
}

function OffView({ onSetup }: { readonly onSetup: (setup: Setup) => void }) {
  const [slot, setSlot] = useState<NoticeState | null>(null);

  const startSetup = async (): Promise<void> => {
    setSlot(null);
    try {
      const setup = (await api("POST", "/api/mfa/setup", {})) as Setup;
      onSetup(setup);
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <section class="card">
      <h2>Two-step sign-in is off</h2>
      <p>
        Add a second step to sign-in: a 6-digit code from an authenticator app such as Google
        Authenticator or Authy.
      </p>
      <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
      <div class="actions">
        <button type="button" class="primary" onClick={() => void startSetup()}>
          Set up two-step sign-in
        </button>
      </div>
    </section>
  );
}

function SetupView({
  setup,
  onCancel,
  onEnabled,
}: {
  readonly setup: Setup;
  readonly onCancel: () => void;
  readonly onEnabled: (codes: string[]) => void;
}) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [slot, setSlot] = useState<NoticeState | null>(null);

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setSlot(null);
    let done: Codes | undefined;
    try {
      done = (await api("POST", "/api/mfa/enable", { password, code })) as Codes;
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
    setBusy(false);
    if (done !== undefined) {
      state.mfaEnabled = true;
      onEnabled(done.recoveryCodes);
    }
  };

  return (
    <section class="card">
      <h2>Set up two-step sign-in</h2>
      <p>
        Add this key to your authenticator app (enter it by hand, or open the link on a phone that
        has one):
      </p>
      <div class="secret mono">{setup.secret}</div>
      <p>
        <a href={setup.otpauthUri}>Open in an authenticator app</a>
      </p>
      <form onSubmit={(event) => void onSubmit(event)}>
        <Field label="Your password">
          <PasswordInput
            value={password}
            onInput={setPassword}
            autocomplete="current-password"
            minLength={1}
          />
        </Field>
        <Field label="The 6-digit code the app shows now">
          <input
            type="text"
            inputMode="numeric"
            autocomplete="one-time-code"
            required
            maxLength={64}
            value={code}
            onInput={(event) => setCode(event.currentTarget.value)}
          />
        </Field>
        <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
        <div class="actions">
          <button type="submit" class="primary" disabled={busy}>
            Turn on
          </button>
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </section>
  );
}

function OnView({
  onReplaced,
  onDisabled,
}: {
  readonly onReplaced: (codes: string[]) => void;
  readonly onDisabled: () => void;
}) {
  const [newPassword, setNewPassword] = useState("");
  const [newCode, setNewCode] = useState("");
  const [newSlot, setNewSlot] = useState<NoticeState | null>(null);

  const [offPassword, setOffPassword] = useState("");
  const [offCode, setOffCode] = useState("");
  const [offRecovery, setOffRecovery] = useState(false);
  const [offSlot, setOffSlot] = useState<NoticeState | null>(null);

  const replaceCodes = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setNewSlot(null);
    try {
      const done = (await api("POST", "/api/mfa/recovery-codes", {
        password: newPassword,
        code: newCode,
      })) as Codes;
      onReplaced(done.recoveryCodes);
    } catch (error) {
      setNewSlot({ kind: "error", content: renderError(error) });
    }
  };

  const turnOff = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setOffSlot(null);
    try {
      await api(
        "POST",
        "/api/mfa/disable",
        offRecovery
          ? { password: offPassword, recoveryCode: offCode }
          : { password: offPassword, code: offCode },
      );
      state.mfaEnabled = false;
      onDisabled();
    } catch (error) {
      setOffSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <>
      <section class="card">
        <h2>Two-step sign-in is on</h2>
        <p>Signing in asks for a code from your authenticator app after the password.</p>
      </section>
      <section class="card">
        <h2>Get new recovery codes</h2>
        <p>This replaces your saved codes: the old ones stop working.</p>
        <form onSubmit={(event) => void replaceCodes(event)}>
          <Field label="Your password">
            <PasswordInput
              value={newPassword}
              onInput={setNewPassword}
              autocomplete="current-password"
              minLength={1}
            />
          </Field>
          <Field label="The 6-digit code the app shows now">
            <input
              type="text"
              inputMode="numeric"
              autocomplete="one-time-code"
              required
              maxLength={64}
              value={newCode}
              onInput={(event) => setNewCode(event.currentTarget.value)}
            />
          </Field>
          <div>
            {newSlot !== null ? <Notice kind={newSlot.kind}>{newSlot.content}</Notice> : null}
          </div>
          <div class="actions">
            <button type="submit">Replace recovery codes</button>
          </div>
        </form>
      </section>
      <section class="card">
        <h2>Turn two-step sign-in off</h2>
        <form onSubmit={(event) => void turnOff(event)}>
          <Field label="Your password">
            <PasswordInput
              value={offPassword}
              onInput={setOffPassword}
              autocomplete="current-password"
              minLength={1}
            />
          </Field>
          <div>
            <label>{offRecovery ? "A recovery code" : "A code from the app"}</label>
            <input
              type="text"
              autocomplete="one-time-code"
              required
              maxLength={64}
              value={offCode}
              onInput={(event) => setOffCode(event.currentTarget.value)}
            />
          </div>
          <div>
            {offSlot !== null ? <Notice kind={offSlot.kind}>{offSlot.content}</Notice> : null}
          </div>
          <div class="actions">
            <button type="submit" class="danger">
              Turn off
            </button>
            <button
              type="button"
              onClick={() => {
                setOffRecovery((prev) => !prev);
                setOffCode("");
              }}
            >
              {offRecovery ? "Use a code from the app instead" : "Use a recovery code instead"}
            </button>
          </div>
        </form>
      </section>
    </>
  );
}

export function SecurityScreen({ initialEnabled }: { readonly initialEnabled: boolean }) {
  // Secrets and recovery codes live only in this component's memory and clear on unmount.
  const [view, setView] = useState<View>(initialEnabled ? { kind: "on" } : { kind: "off" });
  const syncView = (): void => {
    setView(state.mfaEnabled ? { kind: "on" } : { kind: "off" });
  };

  return (
    <>
      <h1>Account security</h1>
      <a href="/dashboard">Back to start</a>
      <div>
        {view.kind === "off" ? (
          <OffView onSetup={(setup) => setView({ kind: "setup", setup })} />
        ) : view.kind === "setup" ? (
          <SetupView
            setup={view.setup}
            onCancel={syncView}
            onEnabled={(codes) =>
              setView({ kind: "recovery", codes, intro: "Two-step sign-in is on." })
            }
          />
        ) : view.kind === "recovery" ? (
          <RecoveryView
            codes={view.codes}
            intro={view.intro}
            onDone={async () => {
              await loadMe();
              syncView();
            }}
          />
        ) : (
          <OnView
            onReplaced={(codes) =>
              setView({ kind: "recovery", codes, intro: "These are your new recovery codes." })
            }
            onDisabled={syncView}
          />
        )}
      </div>
    </>
  );
}
