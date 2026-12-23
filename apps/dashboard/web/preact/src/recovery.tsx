import { api } from "/app/api.js";
import { state } from "/app/state.js";
import { useEffect, useState } from "preact/hooks";
import { Field, Notice, PasswordInput, renderError, type NoticeState } from "./components.js";

export function ForgotScreen() {
  const [email, setEmail] = useState("");
  const [slot, setSlot] = useState<NoticeState | null>(null);

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setSlot(null);
    try {
      await api("POST", "/api/auth/forgot", { email });
      setSlot({
        kind: "ok",
        content:
          "If that address has an account, a reset link is on its way. It works once and expires in 30 minutes.",
      });
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <section class="card auth">
      <h1>Reset your password</h1>
      <form onSubmit={(event) => void onSubmit(event)}>
        <Field label="Email">
          <input
            type="email"
            autocomplete="email"
            required
            value={email}
            onInput={(event) => setEmail(event.currentTarget.value)}
          />
        </Field>
        <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
        <div class="actions">
          <button type="submit" class="primary">
            Send reset link
          </button>
        </div>
      </form>
      <p class="muted">
        <a href="/sign-in">Back to sign in</a>
      </p>
    </section>
  );
}

export function ResetScreen({ token }: { readonly token: string }) {
  const [password, setPassword] = useState("");
  const [slot, setSlot] = useState<NoticeState | null>(null);
  const [done, setDone] = useState(false);

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setSlot(null);
    try {
      await api("POST", "/api/auth/reset", { token, password });
      state.user = null;
      setDone(true);
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <section class="card auth">
      <h1>Choose a new password</h1>
      {done ? (
        <div>
          <Notice kind="ok">
            Password changed. You were signed out everywhere; sign in with the new one.
          </Notice>
          <p>
            <a href="/sign-in">Go to sign in</a>
          </p>
        </div>
      ) : (
        <form onSubmit={(event) => void onSubmit(event)}>
          <Field label="New password" hint="(at least 10 characters)">
            <PasswordInput
              value={password}
              onInput={setPassword}
              autocomplete="new-password"
              minLength={10}
            />
          </Field>
          <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
          <div class="actions">
            <button type="submit" class="primary">
              Set new password
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

export function VerifyScreen({ token }: { readonly token: string }) {
  const [slot, setSlot] = useState<NoticeState | null>(null);
  const [finished, setFinished] = useState(false);

  useEffect(() => {
    let active = true;
    const run = async (): Promise<void> => {
      try {
        await api("POST", "/api/auth/verify", { token });
        state.user = null; // reload the account on the next screen
        if (active) setSlot({ kind: "ok", content: "Your email address is confirmed." });
      } catch (error) {
        if (active) setSlot({ kind: "error", content: renderError(error) });
      } finally {
        if (active) setFinished(true);
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [token]);

  return (
    <section class="card auth">
      <h1>Confirming your email</h1>
      <div>
        {slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}
        {finished ? (
          <p>
            <a href="/dashboard">Continue</a>
          </p>
        ) : null}
      </div>
    </section>
  );
}
