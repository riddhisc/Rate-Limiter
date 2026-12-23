// Project settings and API keys.
import { api } from "./api.js";
import { attempt, button, field, h, notice, table, when } from "./dom.js";
import type { OrgProject } from "./orgs.js";
import { go, router } from "./router.js";

interface ApiKey {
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

export function settingsSection(
  orgId: string,
  project: OrgProject,
  role: string,
  base: string,
): HTMLElement {
  const slot = h("div");
  const name = h("input", { value: project.name, disabled: role === "viewer" });
  const failMode = h(
    "select",
    { disabled: role === "viewer" },
    h(
      "option",
      { value: "open", selected: project.failMode === "open" },
      "Let requests through (fail open)",
    ),
    h(
      "option",
      { value: "closed", selected: project.failMode === "closed" },
      "Block requests (fail closed)",
    ),
  );
  const depth = h("input", {
    type: "number",
    min: 0,
    max: 10,
    value: String(project.trustedProxyDepth),
    disabled: role === "viewer",
  });
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Settings"),
    h(
      "p",
      { class: "muted" },
      "Project ID: ",
      h("code", {}, project.id),
      " · config version ",
      String(project.configVersion),
    ),
    h(
      "div",
      { class: "row" },
      field("Name", name),
      field("When Gatekeeper cannot decide", failMode),
      field("Proxies in front of your app", depth, "(for client IP detection)"),
    ),
    slot,
    role === "viewer"
      ? null
      : h(
          "div",
          { class: "actions" },
          button(
            "Save settings",
            async () => {
              await attempt(
                slot,
                () =>
                  api("PATCH", base, {
                    name: name.value,
                    failMode: failMode.value,
                    trustedProxyDepth: Number(depth.value),
                  }),
                "Saved. The change reaches the API within seconds.",
              );
            },
            "primary",
          ),
          role === "owner"
            ? button(
                "Delete project",
                async () => {
                  if (!confirm(`Delete ${project.name}? Its keys stop working immediately.`))
                    return;
                  if (await attempt(slot, () => api("DELETE", base))) go(`/orgs/${orgId}`);
                },
                "danger",
              )
            : null,
        ),
  );
}

export async function keysSection(base: string, canWrite: boolean): Promise<HTMLElement> {
  const { keys } = (await api("GET", `${base}/keys`)) as { keys: ApiKey[] };
  const slot = h("div");
  const secret = h("div");
  const label = h("input", { placeholder: "for example: production" });
  const reload = (): void => {
    void router();
  };
  const showSecret = (title: string, key: string): void => {
    const copied = h("span", { class: "muted", role: "status" });
    secret.replaceChildren(
      notice("warn", [
        h("strong", {}, title),
        h("p", {}, "Copy it now. It is shown once and cannot be retrieved later."),
        h("div", { class: "secret mono" }, key),
        h(
          "div",
          { class: "actions" },
          button("Copy", async () => {
            // Refused by the browser, or no clipboard at all (plain http): say so, because the key
            // cannot be shown again.
            try {
              await navigator.clipboard.writeText(key);
              copied.textContent = " Copied.";
            } catch {
              copied.textContent = " Could not copy: select the key and copy it by hand.";
            }
          }),
          copied,
        ),
      ]),
    );
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "API keys"),
    secret,
    table(
      ["Key", "Label", "Status", ""],
      keys.map((k) => [
        h("code", {}, `${k.prefix}…`),
        k.label || h("span", { class: "muted" }, "(none)"),
        k.status === "active" && k.rotatingUntil
          ? `rotating until ${when(k.rotatingUntil)}`
          : k.status,
        canWrite && k.status === "active"
          ? h(
              "span",
              {},
              button(
                "Rotate",
                async () => {
                  const out = await attempt(slot, async () => {
                    const path = `${base}/keys/${k.id}/rotate`;
                    return (await api("POST", path)) as IssuedKey & { oldKeyValidUntil: number };
                  });
                  if (out) {
                    showSecret("New key", out.key);
                    slot.append(
                      notice(
                        "ok",
                        `The old key keeps working until ${when(out.oldKeyValidUntil)}.`,
                      ),
                    );
                  }
                },
                "link",
              ),
              button(
                "Revoke",
                async () => {
                  if (!confirm("Revoke this key? Anything using it stops being protected.")) return;
                  if (await attempt(slot, () => api("POST", `${base}/keys/${k.id}/revoke`)))
                    reload();
                },
                "link",
              ),
            )
          : null,
      ]),
      "No keys yet.",
    ),
    slot,
    canWrite
      ? h(
          "div",
          {},
          h("div", { class: "row" }, field("Label", label)),
          h(
            "div",
            { class: "actions" },
            button(
              "Create key",
              async () => {
                const out = await attempt(slot, async () => {
                  const body = { label: label.value, scopes: ["check"] };
                  return (await api("POST", `${base}/keys`, body)) as IssuedKey;
                });
                if (out) {
                  showSecret("Your new key", out.key);
                  label.value = "";
                }
              },
              "primary",
            ),
          ),
        )
      : null,
  );
}
