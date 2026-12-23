// Rules: presets and the rule editor.
import { api } from "./api.js";
import { attempt, button, field, h, notice, table } from "./dom.js";
import { router } from "./router.js";

export interface Penalty {
  challengeAfter: number;
  banAfter: number;
  decayMs: number;
  banLadderMs: number[];
}

/** A rule as the server stores it. Fields the editor has no box for are sent back unchanged. */
export interface RuleSpec {
  id: string;
  routes: string[];
  methods?: string[];
  algorithm: string;
  limit: number;
  windowMs: number;
  burst?: number;
  monthlyQuota?: number;
  leaseTtlMs?: number;
  mode: string;
  penalty?: Penalty;
}

export interface Rule {
  key: string;
  version: number;
  spec: RuleSpec;
}

interface Simulation {
  summary: { total: number; allowed: number; blocked: number; firstBlockAtMs: number | null };
}

export const PRESETS: { none: undefined; repeat: Penalty } = {
  none: undefined,
  repeat: {
    challengeAfter: 2,
    banAfter: 5,
    decayMs: 600000,
    banLadderMs: [60000, 600000, 3600000],
  },
};

export const describeRule = (r: RuleSpec): string =>
  `${String(r.limit)} per ${String(r.windowMs / 1000)}s${r.burst ? `, burst ${String(r.burst)}` : ""}`;

export async function rulesSection(base: string, canWrite: boolean): Promise<HTMLElement> {
  const { rules } = (await api("GET", `${base}/rules`)) as { rules: Rule[] };
  const editor = h("div");
  const open = (rule: Rule | null): void => {
    editor.replaceChildren(ruleEditor(base, rule));
    editor.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Rules"),
    table(
      ["Rule", "Routes", "Limit", "Mode", "Version", ""],
      rules.map((r) => [
        h("strong", {}, r.key),
        r.spec.routes.map((x) => h("div", {}, h("code", {}, x))),
        `${r.spec.algorithm.replaceAll("_", " ")}: ${describeRule(r.spec)}`,
        r.spec.mode === "dry_run" ? h("span", { class: "pill" }, "trial") : "enforcing",
        String(r.version),
        canWrite
          ? button(
              "Edit",
              () => {
                open(r);
              },
              "link",
            )
          : null,
      ]),
      "No rules yet. Without a rule nothing is limited.",
    ),
    canWrite
      ? h(
          "div",
          { class: "actions" },
          button(
            "New rule",
            () => {
              open(null);
            },
            "primary",
          ),
        )
      : null,
    editor,
  );
}

function ruleEditor(base: string, existing: Rule | null): HTMLElement {
  const spec = existing?.spec;
  const slot = h("div");
  const result = h("div");
  const id = h("input", {
    value: spec?.id ?? "",
    disabled: Boolean(spec),
    required: true,
    pattern: "[A-Za-z0-9_\\-]{1,64}",
  });
  const routes = h("textarea", { value: (spec?.routes ?? ["/api/*"]).join("\n") });
  const methods = h("input", {
    value: (spec?.methods ?? []).join(", "),
    placeholder: "all methods",
  });
  const algorithm = h(
    "select",
    {},
    ["fixed_window", "sliding_window_counter", "token_bucket", "concurrency"].map((a) =>
      h(
        "option",
        { value: a, selected: (spec?.algorithm ?? "sliding_window_counter") === a },
        a.replaceAll("_", " "),
      ),
    ),
  );
  const limit = h("input", { type: "number", min: 1, value: String(spec?.limit ?? 100) });
  const windowSeconds = h("input", {
    type: "number",
    min: 1,
    value: String((spec?.windowMs ?? 60000) / 1000),
  });
  const burst = h("input", { type: "number", min: 0, value: String(spec?.burst ?? 0) });
  const quota = h("input", {
    type: "number",
    min: 1,
    value: spec?.monthlyQuota ? String(spec.monthlyQuota) : "",
    placeholder: "none",
  });
  const mode = h(
    "select",
    {},
    h("option", { value: "enforce", selected: spec?.mode !== "dry_run" }, "Enforce"),
    h(
      "option",
      { value: "dry_run", selected: spec?.mode === "dry_run" },
      "Trial (never blocks, only reports)",
    ),
  );
  const preset = h(
    "select",
    { disabled: Boolean(spec) },
    h("option", { value: "none" }, "Just limit requests"),
    h("option", { value: "repeat" }, "Challenge, then ban repeat offenders"),
  );
  const pattern = h(
    "select",
    {},
    ["attack", "steady", "burst"].map((p) => h("option", { value: p }, p)),
  );

  const build = (): RuleSpec => {
    const out: RuleSpec = {
      ...spec,
      id: id.value.trim(),
      routes: routes.value
        .split("\n")
        .map((x) => x.trim())
        .filter(Boolean),
      algorithm: algorithm.value,
      limit: Number(limit.value),
      windowMs: Math.round(Number(windowSeconds.value) * 1000),
      burst: Number(burst.value || 0),
      mode: mode.value,
    };
    const m = methods.value
      .split(",")
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);
    if (m.length > 0) out.methods = m;
    else delete out.methods;
    if (quota.value !== "") out.monthlyQuota = Number(quota.value);
    else delete out.monthlyQuota;
    if (!spec && preset.value === "repeat") out.penalty = PRESETS.repeat;
    return out;
  };

  const test = async (): Promise<void> => {
    result.replaceChildren();
    const out = await attempt(slot, async () => {
      const body = {
        rule: build(),
        pattern: pattern.value,
        subjects: 3,
        ratePerSecond: 1,
        durationMs: 60000,
      };
      return (await api("POST", `${base}/simulate`, body)) as Simulation;
    });
    if (!out) return;
    const s = out.summary;
    result.replaceChildren(
      notice("ok", [
        `Simulated 3 clients for one minute (${pattern.value} traffic): ${String(s.total)} requests, ${String(s.allowed)} allowed, ${String(s.blocked)} blocked`,
        s.firstBlockAtMs === null ? ". Nothing was blocked." : ".",
      ]),
    );
  };

  const save = async (): Promise<void> => {
    result.replaceChildren();
    const rule = build();
    const out = await attempt(
      slot,
      () =>
        existing
          ? api("PUT", `${base}/rules/${encodeURIComponent(rule.id)}`, rule, {
              "if-match": String(existing.version),
            })
          : api("POST", `${base}/rules`, rule),
      "Saved. The change reaches the API within seconds.",
    );
    if (out) {
      setTimeout(() => {
        void router();
      }, 800);
    }
  };

  return h(
    "div",
    { class: "card" },
    h("h2", {}, existing ? `Edit rule ${existing.spec.id}` : "New rule"),
    h("div", { class: "row" }, field("Name", id), field("Algorithm", algorithm)),
    field("Routes", routes, "(one per line; * at the end matches everything below)"),
    h("div", { class: "row" }, field("Methods", methods, "(comma separated)"), field("Mode", mode)),
    h(
      "div",
      { class: "row" },
      field("Limit", limit),
      field("Per (seconds)", windowSeconds),
      field("Burst", burst, "(token bucket)"),
      field("Monthly quota", quota),
    ),
    field("Penalties", preset, existing ? "(kept as saved)" : undefined),
    slot,
    result,
    h(
      "div",
      { class: "actions" },
      button("Save rule", save, "primary"),
      h("span", { class: "muted" }, "Try it first:"),
      pattern,
      button("Test", test),
    ),
  );
}
