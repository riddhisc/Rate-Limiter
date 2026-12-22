// Rules: presets and the rule editor.
import { api } from "./api.js";
import { attempt, button, field, h, notice, table } from "./dom.js";
import { router } from "./router.js";

export const PRESETS = {
  none: undefined,
  repeat: {
    challengeAfter: 2,
    banAfter: 5,
    decayMs: 600000,
    banLadderMs: [60000, 600000, 3600000],
  },
};

export const describeRule = (r) =>
  `${String(r.limit)} per ${String(r.windowMs / 1000)}s${r.burst ? `, burst ${String(r.burst)}` : ""}`;

export async function rulesSection(base, canWrite) {
  const { rules } = await api("GET", `${base}/rules`);
  const editor = h("div");
  const open = (rule) => {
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
        canWrite ? button(canWrite ? "Edit" : "View", () => open(r), "link") : null,
      ]),
      "No rules yet. Without a rule nothing is limited.",
    ),
    canWrite
      ? h(
          "div",
          { class: "actions" },
          button("New rule", () => open(null), "primary"),
        )
      : null,
    editor,
  );
}

function ruleEditor(base, existing) {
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

  const build = () => {
    const out = {
      ...(spec ?? {}),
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
    if (!spec && PRESETS[preset.value]) out.penalty = PRESETS[preset.value];
    return out;
  };

  const test = async () => {
    result.replaceChildren();
    const out = await attempt(slot, () =>
      api("POST", `${base}/simulate`, {
        rule: build(),
        pattern: pattern.value,
        subjects: 3,
        ratePerSecond: 1,
        durationMs: 60000,
      }),
    );
    if (!out) return;
    const s = out.summary;
    result.replaceChildren(
      notice("ok", [
        `Simulated 3 clients for one minute (${pattern.value} traffic): ${String(s.total)} requests, ${String(s.allowed)} allowed, ${String(s.blocked)} blocked`,
        s.firstBlockAtMs === null ? ". Nothing was blocked." : ".",
      ]),
    );
  };

  const save = async () => {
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
    if (out) setTimeout(() => router(), 800);
  };

  return h(
    "div",
    { class: "card" },
    h("h2", {}, existing ? `Edit rule ${spec.id}` : "New rule"),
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
