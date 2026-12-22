// The security screen: password, authenticator app and recovery codes.
import { api } from "./api.js";
import { loadMe } from "./auth.js";
import { attempt, button, field, h, link, notice } from "./dom.js";
import { mount } from "./layout.js";
import { state } from "./state.js";

interface Setup {
  secret: string;
  otpauthUri: string;
}

interface Codes {
  recoveryCodes: string[];
}

export async function securityPage(): Promise<void> {
  await loadMe();
  const body = h("div");
  const show = (...nodes: HTMLElement[]): void => {
    body.replaceChildren(...nodes.flat());
  };
  const render = (): void => {
    if (state.mfaEnabled) showOn();
    else showOff();
  };

  const recoveryView = (codes: string[], intro: string): void => {
    const copied = h("span", { class: "muted" });
    show(
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Your recovery codes"),
        notice("warn", [
          h("strong", {}, intro),
          h(
            "p",
            {},
            "Each code works once if you lose your authenticator app. They are shown only now: save them somewhere safe.",
          ),
        ]),
        h(
          "ul",
          { class: "secret mono" },
          codes.map((c) => h("li", {}, c)),
        ),
        h(
          "div",
          { class: "actions" },
          button("Copy", async () => {
            try {
              await navigator.clipboard.writeText(codes.join("\n"));
              copied.textContent = " Copied.";
            } catch {
              copied.textContent = " Could not copy: select the codes and copy them by hand.";
            }
          }),
          copied,
          button(
            "I saved them",
            async () => {
              await loadMe();
              render();
            },
            "primary",
          ),
        ),
      ),
    );
  };

  const showOff = (): void => {
    const slot = h("div");
    show(
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Two-step sign-in is off"),
        h(
          "p",
          {},
          "Add a second step to sign-in: a 6-digit code from an authenticator app such as Google Authenticator or Authy.",
        ),
        slot,
        h(
          "div",
          { class: "actions" },
          button(
            "Set up two-step sign-in",
            async () => {
              const setup = await attempt(slot, async () => {
                return (await api("POST", "/api/mfa/setup", {})) as Setup;
              });
              if (setup) showSetup(setup);
            },
            "primary",
          ),
        ),
      ),
    );
  };

  const showSetup = (setup: Setup): void => {
    const slot = h("div");
    const password = h("input", {
      type: "password",
      autocomplete: "current-password",
      required: true,
    });
    const code = h("input", {
      type: "text",
      inputMode: "numeric",
      autocomplete: "one-time-code",
      required: true,
      maxLength: 64,
    });
    const submit = h("button", { type: "submit", class: "primary" }, "Turn on");
    show(
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Set up two-step sign-in"),
        h(
          "p",
          {},
          "Add this key to your authenticator app (enter it by hand, or open the link on a phone that has one):",
        ),
        h("div", { class: "secret mono" }, setup.secret),
        h("p", {}, link(setup.otpauthUri, "Open in an authenticator app")),
        h(
          "form",
          {
            onsubmit: async (event: Event) => {
              event.preventDefault();
              submit.disabled = true;
              const done = await attempt(slot, async () => {
                const body = { password: password.value, code: code.value };
                return (await api("POST", "/api/mfa/enable", body)) as Codes;
              });
              submit.disabled = false;
              if (done) {
                state.mfaEnabled = true;
                recoveryView(done.recoveryCodes, "Two-step sign-in is on.");
              }
            },
          },
          field("Your password", password),
          field("The 6-digit code the app shows now", code),
          slot,
          h("div", { class: "actions" }, submit, button("Cancel", render)),
        ),
      ),
    );
  };

  const showOn = (): void => {
    const offSlot = h("div");
    const offPassword = h("input", {
      type: "password",
      autocomplete: "current-password",
      required: true,
    });
    const offCode = h("input", {
      type: "text",
      autocomplete: "one-time-code",
      required: true,
      maxLength: 64,
    });
    let offRecovery = false;
    const offLabel = h("label", {}, "A code from the app");
    const offToggle = button("Use a recovery code instead", () => {
      offRecovery = !offRecovery;
      offLabel.textContent = offRecovery ? "A recovery code" : "A code from the app";
      offToggle.textContent = offRecovery
        ? "Use a code from the app instead"
        : "Use a recovery code instead";
      offCode.value = "";
    });
    const newSlot = h("div");
    const newPassword = h("input", {
      type: "password",
      autocomplete: "current-password",
      required: true,
    });
    const newCode = h("input", {
      type: "text",
      inputMode: "numeric",
      autocomplete: "one-time-code",
      required: true,
      maxLength: 64,
    });
    show(
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Two-step sign-in is on"),
        h("p", {}, "Signing in asks for a code from your authenticator app after the password."),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Get new recovery codes"),
        h("p", {}, "This replaces your saved codes: the old ones stop working."),
        h(
          "form",
          {
            onsubmit: async (event: Event) => {
              event.preventDefault();
              const done = await attempt(newSlot, async () => {
                const body = { password: newPassword.value, code: newCode.value };
                return (await api("POST", "/api/mfa/recovery-codes", body)) as Codes;
              });
              if (done) recoveryView(done.recoveryCodes, "These are your new recovery codes.");
            },
          },
          field("Your password", newPassword),
          field("The 6-digit code the app shows now", newCode),
          newSlot,
          h("div", { class: "actions" }, h("button", { type: "submit" }, "Replace recovery codes")),
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Turn two-step sign-in off"),
        h(
          "form",
          {
            onsubmit: async (event: Event) => {
              event.preventDefault();
              const done = await attempt(offSlot, () =>
                api(
                  "POST",
                  "/api/mfa/disable",
                  offRecovery
                    ? { password: offPassword.value, recoveryCode: offCode.value }
                    : { password: offPassword.value, code: offCode.value },
                ),
              );
              if (done) {
                state.mfaEnabled = false;
                render();
              }
            },
          },
          field("Your password", offPassword),
          h("div", {}, offLabel, offCode),
          offSlot,
          h(
            "div",
            { class: "actions" },
            h("button", { type: "submit", class: "danger" }, "Turn off"),
            offToggle,
          ),
        ),
      ),
    );
  };

  mount(h("h1", {}, "Account security"), link("/dashboard", "Back to start"), body);
  render();
}
