// Allow and block lists.
import { api } from "./api.js";
import { attempt, button, field, h } from "./dom.js";

/** `type` is not checked here: the server refuses the ones it does not know, naming the line. */
interface Entry {
  type: string;
  value: string;
}

const toLines = (entries: Entry[]): string => entries.map((e) => `${e.type} ${e.value}`).join("\n");

function fromLines(text: string): Entry[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [type = "", ...rest] = line.split(/\s+/);
      return { type, value: rest.join(" ") };
    });
}

export async function listsSection(base: string, canWrite: boolean): Promise<HTMLElement> {
  const lists = (await api("GET", `${base}/lists`)) as { allowlist: Entry[]; denylist: Entry[] };
  const slot = h("div");
  const allow = h("textarea", {
    value: toLines(lists.allowlist),
    disabled: !canWrite,
    placeholder: "ip 203.0.113.0/24",
  });
  const deny = h("textarea", {
    value: toLines(lists.denylist),
    disabled: !canWrite,
    placeholder: "ip 198.51.100.7",
  });
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Allow and deny lists"),
    h(
      "p",
      { class: "muted" },
      "One entry per line: ",
      h("code", {}, "ip"),
      ", ",
      h("code", {}, "api_key"),
      " or ",
      h("code", {}, "user"),
      " followed by the value. IPs may be ranges like 10.0.0.0/8. A denied client is always blocked; an allowed one skips the rules.",
    ),
    h("div", { class: "row" }, field("Always allow", allow), field("Always block", deny)),
    slot,
    canWrite
      ? h(
          "div",
          { class: "actions" },
          button(
            "Save lists",
            () =>
              attempt(
                slot,
                () =>
                  api("PUT", `${base}/lists`, {
                    allowlist: fromLines(allow.value),
                    denylist: fromLines(deny.value),
                  }),
                "Saved.",
              ),
            "primary",
          ),
        )
      : null,
  );
}
