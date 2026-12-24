import { api } from "/app/api.js";
import { router } from "/app/router.js";
import { describeRule, PRESETS, type Rule, type RuleSpec } from "/app/rules.js";
import { useEffect, useRef, useState } from "preact/hooks";
import { Field, Notice, renderError, type NoticeState } from "./components.js";
import { DataTable } from "./org-sections.js";

interface Simulation {
  summary: { total: number; allowed: number; blocked: number; firstBlockAtMs: number | null };
}

interface OpenState {
  readonly rule: Rule | null;
  readonly seq: number;
}

function RuleEditor({
  base,
  existing,
  onSaved,
}: {
  readonly base: string;
  readonly existing: Rule | null;
  readonly onSaved: () => void;
}) {
  const spec = existing?.spec;
  const [id, setId] = useState(spec?.id ?? "");
  const [routes, setRoutes] = useState((spec?.routes ?? ["/api/*"]).join("\n"));
  const [methods, setMethods] = useState((spec?.methods ?? []).join(", "));
  const [algorithm, setAlgorithm] = useState(spec?.algorithm ?? "sliding_window_counter");
  const [limit, setLimit] = useState(String(spec?.limit ?? 100));
  const [windowSeconds, setWindowSeconds] = useState(String((spec?.windowMs ?? 60000) / 1000));
  const [burst, setBurst] = useState(String(spec?.burst ?? 0));
  const [quota, setQuota] = useState(spec?.monthlyQuota ? String(spec.monthlyQuota) : "");
  const [mode, setMode] = useState(spec?.mode === "dry_run" ? "dry_run" : "enforce");
  const [preset, setPreset] = useState("none");
  const [pattern, setPattern] = useState("attack");
  const [slot, setSlot] = useState<NoticeState | null>(null);
  const [result, setResult] = useState<NoticeState | null>(null);

  const build = (): RuleSpec => {
    const out: RuleSpec = {
      ...spec,
      id: id.trim(),
      routes: routes
        .split("\n")
        .map((x) => x.trim())
        .filter(Boolean),
      algorithm,
      limit: Number(limit),
      windowMs: Math.round(Number(windowSeconds) * 1000),
      burst: Number(burst || 0),
      mode,
    };
    const m = methods
      .split(",")
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);
    if (m.length > 0) out.methods = m;
    else delete out.methods;
    if (quota !== "") out.monthlyQuota = Number(quota);
    else delete out.monthlyQuota;
    if (!spec && preset === "repeat") out.penalty = PRESETS.repeat;
    return out;
  };

  const test = async (): Promise<void> => {
    setResult(null);
    setSlot(null);
    try {
      const body = {
        rule: build(),
        pattern,
        subjects: 3,
        ratePerSecond: 1,
        durationMs: 60000,
      };
      const out = (await api("POST", `${base}/simulate`, body)) as Simulation;
      const s = out.summary;
      setResult({
        kind: "ok",
        content: `Simulated 3 clients for one minute (${pattern} traffic): ${String(s.total)} requests, ${String(s.allowed)} allowed, ${String(s.blocked)} blocked${s.firstBlockAtMs === null ? ". Nothing was blocked." : "."}`,
      });
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  const save = async (): Promise<void> => {
    setResult(null);
    setSlot(null);
    const rule = build();
    try {
      if (existing) {
        await api("PUT", `${base}/rules/${encodeURIComponent(rule.id)}`, rule, {
          "if-match": String(existing.version),
        });
      } else {
        await api("POST", `${base}/rules`, rule);
      }
      setSlot({ kind: "ok", content: "Saved. The change reaches the API within seconds." });
      onSaved();
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <div class="card">
      <h2>{existing ? `Edit rule ${existing.spec.id}` : "New rule"}</h2>
      <div class="row">
        <Field label="Name">
          <input
            value={id}
            disabled={Boolean(spec)}
            required
            pattern="[A-Za-z0-9_\-]{1,64}"
            onInput={(event) => setId(event.currentTarget.value)}
          />
        </Field>
        <Field label="Algorithm">
          <select value={algorithm} onChange={(event) => setAlgorithm(event.currentTarget.value)}>
            {["fixed_window", "sliding_window_counter", "token_bucket", "concurrency"].map((a) => (
              <option value={a}>{a.replaceAll("_", " ")}</option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Routes" hint="(one per line; * at the end matches everything below)">
        <textarea value={routes} onInput={(event) => setRoutes(event.currentTarget.value)} />
      </Field>
      <div class="row">
        <Field label="Methods" hint="(comma separated)">
          <input
            value={methods}
            placeholder="all methods"
            onInput={(event) => setMethods(event.currentTarget.value)}
          />
        </Field>
        <Field label="Mode">
          <select value={mode} onChange={(event) => setMode(event.currentTarget.value)}>
            <option value="enforce">Enforce</option>
            <option value="dry_run">Trial (never blocks, only reports)</option>
          </select>
        </Field>
      </div>
      <div class="row">
        <Field label="Limit">
          <input
            type="number"
            min={1}
            value={limit}
            onInput={(event) => setLimit(event.currentTarget.value)}
          />
        </Field>
        <Field label="Per (seconds)">
          <input
            type="number"
            min={1}
            value={windowSeconds}
            onInput={(event) => setWindowSeconds(event.currentTarget.value)}
          />
        </Field>
        <Field label="Burst" hint="(token bucket)">
          <input
            type="number"
            min={0}
            value={burst}
            onInput={(event) => setBurst(event.currentTarget.value)}
          />
        </Field>
        <Field label="Monthly quota">
          <input
            type="number"
            min={1}
            value={quota}
            placeholder="none"
            onInput={(event) => setQuota(event.currentTarget.value)}
          />
        </Field>
      </div>
      <Field label="Penalties" {...(existing ? { hint: "(kept as saved)" } : {})}>
        <select
          value={preset}
          disabled={Boolean(spec)}
          onChange={(event) => setPreset(event.currentTarget.value)}
        >
          <option value="none">Just limit requests</option>
          <option value="repeat">Challenge, then ban repeat offenders</option>
        </select>
      </Field>
      <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
      <div>{result !== null ? <Notice kind={result.kind}>{result.content}</Notice> : null}</div>
      <div class="actions">
        <button type="button" class="primary" onClick={() => void save()}>
          Save rule
        </button>
        <span class="muted">Try it first:</span>
        <select value={pattern} onChange={(event) => setPattern(event.currentTarget.value)}>
          {["attack", "steady", "burst"].map((p) => (
            <option value={p}>{p}</option>
          ))}
        </select>
        <button type="button" onClick={() => void test()}>
          Test
        </button>
      </div>
    </div>
  );
}

export function RulesCard({
  base,
  canWrite,
  rules,
}: {
  readonly base: string;
  readonly canWrite: boolean;
  readonly rules: readonly Rule[];
}) {
  const [openState, setOpenState] = useState<OpenState | null>(null);
  const editorRef = useRef<HTMLDivElement | null>(null);
  // Lives in RulesCard so switching rules or pressing Test/Save never cancels a pending reload;
  // cancelled only when leaving the screen (RulesCard unmount).
  const reloadTimers = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      for (const timer of reloadTimers.current) clearTimeout(timer);
      reloadTimers.current = [];
    };
  }, []);

  useEffect(() => {
    if (openState !== null) {
      editorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [openState]);

  const open = (rule: Rule | null): void => {
    setOpenState((prev) => ({ rule, seq: (prev?.seq ?? 0) + 1 }));
  };

  const scheduleReload = (): void => {
    const id = setTimeout(() => {
      reloadTimers.current = reloadTimers.current.filter((t) => t !== id);
      void router();
    }, 800);
    reloadTimers.current.push(id);
  };

  return (
    <>
      <h2>Rules</h2>
      <DataTable
        headers={["Rule", "Routes", "Limit", "Mode", "Version", ""]}
        rows={rules.map((r) => [
          <strong>{r.key}</strong>,
          r.spec.routes.map((x) => (
            <div>
              <code>{x}</code>
            </div>
          )),
          `${r.spec.algorithm.replaceAll("_", " ")}: ${describeRule(r.spec)}`,
          r.spec.mode === "dry_run" ? <span class="pill">trial</span> : "enforcing",
          String(r.version),
          canWrite ? (
            <button type="button" class="link" onClick={() => open(r)}>
              Edit
            </button>
          ) : null,
        ])}
        emptyText="No rules yet. Without a rule nothing is limited."
      />
      {canWrite ? (
        <div class="actions">
          <button type="button" class="primary" onClick={() => open(null)}>
            New rule
          </button>
        </div>
      ) : null}
      <div ref={editorRef}>
        {openState !== null ? (
          <RuleEditor
            key={`${openState.rule?.spec.id ?? "__new__"}-${String(openState.seq)}`}
            base={base}
            existing={openState.rule}
            onSaved={scheduleReload}
          />
        ) : null}
      </div>
    </>
  );
}
