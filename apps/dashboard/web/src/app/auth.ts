// Sign up, sign in, the second step, password reset and e-mail confirmation.
import { api } from "./api.js";
import { attempt, button, field, h, link, notice } from "./dom.js";
import { mount } from "./layout.js";
import { afterSignIn } from "./router.js";
import { state, ui, type Me } from "./state.js";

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

export function authPage(mode: "login" | "signup", demoOn: boolean): void {
  const signup = mode === "signup";
  const slot = h("div");
  const email = h("input", { type: "email", autocomplete: "email", required: true });
  if (!signup && ui.lastEmail !== "") email.value = ui.lastEmail;
  const password = h("input", {
    type: "password",
    autocomplete: signup ? "new-password" : "current-password",
    required: true,
    minLength: signup ? 10 : 1,
  });
  const submit = h(
    "button",
    { type: "submit", class: "primary" },
    signup ? "Create account" : "Sign in",
  );
  const form = h(
    "form",
    {
      onsubmit: async (event: Event) => {
        event.preventDefault();
        submit.disabled = true;
        const ok = await attempt(slot, async () => {
          const body = { email: email.value, password: password.value };
          // Sign-up answers with no second step, so one type describes both.
          return (await api(
            "POST",
            signup ? "/api/auth/signup" : "/api/auth/login",
            body,
          )) as LoginResult;
        });
        submit.disabled = false;
        if (ok && !signup && ok.mfaRequired === true) {
          form.replaceWith(secondStep(ok.challenge));
        } else if (ok && signup) {
          // Sign-up itself opens no session, and answers the same whether or not the address was
          // already registered. So sign in with the details just typed: for a new account that
          // works at once, and for an address that was already taken the password is simply wrong,
          // which looks like any other failed sign-in.
          ui.lastEmail = email.value;
          const signedIn = await signInQuietly(email.value, password.value);
          if (signedIn) return;
          form.replaceWith(
            h(
              "div",
              {},
              notice("ok", "Your account is created."),
              h(
                "p",
                {},
                link("/sign-in", "Sign in"),
                " to continue. We also sent a confirmation email to the address you gave; look in your spam folder if you want it.",
              ),
            ),
          );
        } else if (ok) {
          await loadMe();
          afterSignIn();
        }
      },
    },
    field("Email", email),
    field("Password", password, signup ? "(at least 10 characters)" : undefined),
    slot,
    h("div", { class: "actions" }, submit),
  );
  mount(
    h(
      "section",
      { class: "card auth auth-page" },
      h("h1", {}, signup ? "Create your account" : "Sign in"),
      h(
        "p",
        { class: "muted" },
        signup
          ? "Free. You get a sample project to try right away."
          : "Welcome back. Sign in to manage your projects, keys and rules.",
      ),
      form,
      h(
        "p",
        { class: "muted" },
        signup ? "Already have an account? " : "New here? ",
        link(signup ? "/sign-in" : "/sign-up", signup ? "Sign in" : "Create an account"),
      ),
      signup ? null : h("p", { class: "muted" }, link("/forgot-password", "Forgot password?")),
      demoOn ? h("p", { class: "or", "aria-hidden": "true" }, "or") : null,
      demoOn
        ? h(
            "a",
            { class: "btn-ghost big block", href: "/demo" },
            "Try the demo workspace (no sign-up)",
          )
        : null,
    ),
  );
}

/** The second sign-in step: a code from the authenticator app, or one of the saved recovery codes. */
function secondStep(challenge: string): HTMLFormElement {
  const slot = h("div");
  let useRecovery = false;
  const input = h("input", {
    type: "text",
    inputMode: "numeric",
    autocomplete: "one-time-code",
    required: true,
    maxLength: 64,
  });
  const label = h("label", {}, "Code from your authenticator app");
  const submit = h("button", { type: "submit", class: "primary" }, "Verify");
  const toggle = button("Use a recovery code instead", () => {
    useRecovery = !useRecovery;
    label.textContent = useRecovery ? "Recovery code" : "Code from your authenticator app";
    toggle.textContent = useRecovery
      ? "Use a code from the app instead"
      : "Use a recovery code instead";
    input.inputMode = useRecovery ? "text" : "numeric";
    input.value = "";
  });
  return h(
    "form",
    {
      onsubmit: async (event: Event) => {
        event.preventDefault();
        submit.disabled = true;
        const ok = await attempt(slot, () =>
          api(
            "POST",
            "/api/auth/login/mfa",
            useRecovery
              ? { challenge, recoveryCode: input.value }
              : { challenge, code: input.value },
          ),
        );
        submit.disabled = false;
        if (ok) {
          await loadMe();
          afterSignIn();
        }
      },
    },
    h("p", {}, "Your password was right. Enter the second step to finish signing in."),
    h("div", {}, label, input),
    slot,
    h("div", { class: "actions" }, submit, toggle),
    h(
      "p",
      { class: "muted" },
      "Codes stop working after a few wrong tries or five minutes. ",
      link("/sign-in", "Start again"),
    ),
  );
}

export function forgotPage(): void {
  const slot = h("div");
  const email = h("input", { type: "email", autocomplete: "email", required: true });
  const form = h(
    "form",
    {
      onsubmit: async (event: Event) => {
        event.preventDefault();
        await attempt(
          slot,
          () => api("POST", "/api/auth/forgot", { email: email.value }),
          "If that address has an account, a reset link is on its way. It works once and expires in 30 minutes.",
        );
      },
    },
    field("Email", email),
    slot,
    h(
      "div",
      { class: "actions" },
      h("button", { type: "submit", class: "primary" }, "Send reset link"),
    ),
  );
  mount(
    h(
      "section",
      { class: "card auth" },
      h("h1", {}, "Reset your password"),
      form,
      h("p", { class: "muted" }, link("/sign-in", "Back to sign in")),
    ),
  );
}

export function resetPage(token: string): void {
  const slot = h("div");
  const password = h("input", {
    type: "password",
    autocomplete: "new-password",
    required: true,
    minLength: 10,
  });
  const form = h(
    "form",
    {
      onsubmit: async (event: Event) => {
        event.preventDefault();
        const ok = await attempt(slot, () =>
          api("POST", "/api/auth/reset", { token, password: password.value }),
        );
        if (ok) {
          state.user = null;
          form.replaceWith(
            h(
              "div",
              {},
              notice(
                "ok",
                "Password changed. You were signed out everywhere; sign in with the new one.",
              ),
              h("p", {}, link("/sign-in", "Go to sign in")),
            ),
          );
        }
      },
    },
    field("New password", password, "(at least 10 characters)"),
    slot,
    h(
      "div",
      { class: "actions" },
      h("button", { type: "submit", class: "primary" }, "Set new password"),
    ),
  );
  mount(h("section", { class: "card auth" }, h("h1", {}, "Choose a new password"), form));
}

export async function verifyPage(token: string): Promise<void> {
  const slot = h("div");
  mount(h("section", { class: "card auth" }, h("h1", {}, "Confirming your email"), slot));
  const ok = await attempt(
    slot,
    () => api("POST", "/api/auth/verify", { token }),
    "Your email address is confirmed.",
  );
  if (ok) state.user = null; // reload the account on the next screen
  slot.append(h("p", {}, link("/dashboard", "Continue")));
}

export async function loadMe(): Promise<void> {
  const me = (await api("GET", "/api/me")) as Me;
  state.user = me.user;
  state.orgs = me.orgs;
  state.mfaEnabled = me.mfaEnabled === true;
}
