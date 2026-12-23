import { api, loadMe } from "/app/api.js";
import { afterSignIn } from "/app/router.js";
import { ui } from "/app/state.js";
import { useState } from "preact/hooks";
import { Field, Notice, PasswordInput, renderError, type NoticeState } from "./components.js";

/** The answer to POST /api/auth/login: signed in, or a second step is wanted. */
type LoginResult = { mfaRequired: true; challenge: string } | { mfaRequired?: false };

/** Tries to sign in right after sign-up. True when it worked and the page has moved on. */
async function signInQuietly(emailValue: string, passwordValue: string): Promise<boolean> {
  try {
    const result = (await api(
      "POST",
      "/api/auth/login",
      { email: emailValue, password: passwordValue },
      {},
      { quiet: true },
    )) as LoginResult;
    if (result.mfaRequired === true) return false;
    await loadMe();
    afterSignIn();
    return true;
  } catch {
    return false;
  }
}

/** The second sign-in step: a code from the authenticator app, or one of the saved recovery codes. */
function SecondStep({ challenge }: { readonly challenge: string }) {
  const [useRecovery, setUseRecovery] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [slot, setSlot] = useState<NoticeState | null>(null);

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setSlot(null);
    let ok = false;
    try {
      await api(
        "POST",
        "/api/auth/login/mfa",
        useRecovery ? { challenge, recoveryCode: value } : { challenge, code: value },
      );
      ok = true;
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
    setBusy(false);
    if (ok) {
      await loadMe();
      afterSignIn();
    }
  };

  return (
    <form onSubmit={(event) => void onSubmit(event)}>
      <p>Your password was right. Enter the second step to finish signing in.</p>
      <div>
        <label>{useRecovery ? "Recovery code" : "Code from your authenticator app"}</label>
        <input
          type="text"
          inputMode={useRecovery ? "text" : "numeric"}
          autocomplete="one-time-code"
          required
          maxLength={64}
          value={value}
          onInput={(event) => setValue(event.currentTarget.value)}
        />
      </div>
      <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
      <div class="actions">
        <button type="submit" class="primary" disabled={busy}>
          Verify
        </button>
        <button
          type="button"
          onClick={() => {
            setUseRecovery((prev) => !prev);
            setValue("");
          }}
        >
          {useRecovery ? "Use a code from the app instead" : "Use a recovery code instead"}
        </button>
      </div>
      <p class="muted">
        {"Codes stop working after a few wrong tries or five minutes. "}
        <a href="/sign-in">Start again</a>
      </p>
    </form>
  );
}

export function AuthScreen({
  mode,
  demoOn,
}: {
  readonly mode: "login" | "signup";
  readonly demoOn: boolean;
}) {
  const signup = mode === "signup";
  const [email, setEmail] = useState(!signup && ui.lastEmail !== "" ? ui.lastEmail : "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [slot, setSlot] = useState<NoticeState | null>(null);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [created, setCreated] = useState(false);

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setSlot(null);
    let ok: LoginResult | undefined;
    try {
      ok = (await api("POST", signup ? "/api/auth/signup" : "/api/auth/login", {
        email,
        password,
      })) as LoginResult;
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
    setBusy(false);
    if (ok !== undefined && !signup && ok.mfaRequired === true) {
      setChallenge(ok.challenge);
    } else if (ok !== undefined && signup) {
      // Sign-up itself opens no session, and answers the same whether or not the address was
      // already registered. So sign in with the details just typed: for a new account that
      // works at once, and for an address that was already taken the password is simply wrong,
      // which looks like any other failed sign-in.
      ui.lastEmail = email;
      const signedIn = await signInQuietly(email, password);
      if (signedIn) return;
      setCreated(true);
    } else if (ok !== undefined) {
      await loadMe();
      afterSignIn();
    }
  };

  let body;
  if (challenge !== null) {
    body = <SecondStep challenge={challenge} />;
  } else if (created) {
    body = (
      <div>
        <Notice kind="ok">Your account is created.</Notice>
        <p>
          <a href="/sign-in">Sign in</a>
          {
            " to continue. We also sent a confirmation email to the address you gave; look in your spam folder if you want it."
          }
        </p>
      </div>
    );
  } else {
    body = (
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
        <Field label="Password" {...(signup ? { hint: "(at least 10 characters)" } : {})}>
          <PasswordInput
            value={password}
            onInput={setPassword}
            autocomplete={signup ? "new-password" : "current-password"}
            minLength={signup ? 10 : 1}
          />
        </Field>
        <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
        <div class="actions">
          <button type="submit" class="primary" disabled={busy}>
            {signup ? "Create account" : "Sign in"}
          </button>
        </div>
      </form>
    );
  }

  return (
    <section class="card auth auth-page">
      <h1>{signup ? "Create your account" : "Sign in"}</h1>
      <p class="muted">
        {signup
          ? "Free. You get a sample project to try right away."
          : "Welcome back. Sign in to manage your projects, keys and rules."}
      </p>
      {body}
      <p class="muted">
        {signup ? "Already have an account? " : "New here? "}
        <a href={signup ? "/sign-in" : "/sign-up"}>{signup ? "Sign in" : "Create an account"}</a>
      </p>
      {signup ? null : (
        <p class="muted">
          <a href="/forgot-password">Forgot password?</a>
        </p>
      )}
      {demoOn ? (
        <p class="or" aria-hidden="true">
          or
        </p>
      ) : null}
      {demoOn ? (
        <a class="btn-ghost big block" href="/demo">
          Try the demo workspace (no sign-up)
        </a>
      ) : null}
    </section>
  );
}
