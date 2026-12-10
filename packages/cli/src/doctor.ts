import type { Args } from "./args.js";
import { UsageError, type Io } from "./io.js";

export const DOCTOR_USAGE =
  "gatekeeper doctor --url <api url> --key <api key> [--ops-token t] [--timeout seconds] [--json]\n" +
  "  --url and --key fall back to GATEKEEPER_API_URL and GATEKEEPER_API_KEY.";

type Level = "ok" | "warn" | "fail";
interface Finding {
  readonly level: Level;
  readonly name: string;
  readonly detail: string;
  readonly hint?: string;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly ms: number;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const SDK_BUDGET_MS = 100;

/** Prints a value from a server reply without trusting its type. */
const show = (v: unknown): string =>
  typeof v === "string" || typeof v === "number" ? String(v) : "unknown";

export async function doctor(args: Args, io: Io): Promise<number> {
  const rawUrl = args.str("url") ?? io.env.GATEKEEPER_API_URL;
  const key = args.str("key") ?? io.env.GATEKEEPER_API_KEY;
  if (rawUrl === undefined || rawUrl === "")
    throw new UsageError(`missing --url. Usage: ${DOCTOR_USAGE}`);
  if (key === undefined || key === "")
    throw new UsageError(`missing --key. Usage: ${DOCTOR_USAGE}`);
  let base: URL;
  try {
    base = new URL(rawUrl);
  } catch {
    throw new UsageError(`--url is not a valid URL: ${rawUrl}`);
  }
  if (base.protocol !== "https:" && base.protocol !== "http:")
    throw new UsageError("--url must start with http:// or https://");
  const root = base.origin;
  const opsToken = args.str("ops-token") ?? io.env.GATEKEEPER_OPS_TOKEN;
  const timeoutMs = args.num("timeout", 30) * 1000;

  const call = async (
    path: string,
    init: { method?: string; token?: string; body?: string },
  ): Promise<Reply | { error: string }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    const started = io.now();
    try {
      const res = await io.fetch(`${root}${path}`, {
        method: init.method ?? "GET",
        headers: {
          ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: controller.signal,
      });
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        // not JSON, keep the text
      }
      return { status: res.status, body, ms: io.now() - started };
    } catch (e) {
      const aborted = controller.signal.aborted;
      return {
        error: aborted
          ? `no answer within ${String(timeoutMs / 1000)}s`
          : e instanceof Error
            ? e.message
            : "request failed",
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const findings: Finding[] = [];
  const add = (f: Finding): void => {
    findings.push(f);
  };

  const local =
    base.hostname === "localhost" || base.hostname === "127.0.0.1" || base.hostname === "[::1]";
  if (base.protocol === "http:" && !local)
    add({
      level: "warn",
      name: "transport",
      detail: "the URL uses plain http",
      hint: "API keys travel in the Authorization header. Use https outside local development.",
    });

  const health = await call("/healthz", {});
  if ("error" in health)
    add({
      level: "fail",
      name: "reach the API",
      detail: health.error,
      hint: "Check the URL. A free Render service can take 30 to 60 seconds to wake up: retry, or raise --timeout.",
    });
  else if (health.status !== 200)
    add({
      level: "fail",
      name: "reach the API",
      detail: `/healthz answered ${String(health.status)}`,
      hint: "Is the URL the API itself, not the website or a proxy in front of it?",
    });
  else
    add({
      level: health.ms > 5000 ? "warn" : "ok",
      name: "reach the API",
      detail: `/healthz ok in ${String(health.ms)} ms`,
      ...(health.ms > 5000
        ? { hint: "Slow first answer: the service was probably asleep (cold start)." }
        : {}),
    });

  const reachable = findings.every((f) => f.level !== "fail");
  if (reachable) {
    const ready = await call("/readyz", opsToken === undefined ? {} : { token: opsToken });
    if ("error" in ready) add({ level: "fail", name: "dependencies", detail: ready.error });
    else {
      const b = isObj(ready.body) ? ready.body : {};
      const detail =
        typeof b.redis === "string"
          ? `redis ${b.redis}, config ${typeof b.config === "string" ? b.config : "unknown"}`
          : "details hidden (pass --ops-token to see Redis and config state)";
      if (ready.status === 200) add({ level: "ok", name: "dependencies", detail });
      else
        add({
          level: "fail",
          name: "dependencies",
          detail: `not ready (${String(ready.status)}): ${detail}`,
          hint: "The API cannot reach Redis or has no rules loaded. See docs/runbooks.",
        });
    }

    const test = await call("/v1/connection-test", { method: "POST", token: key, body: "{}" });
    if ("error" in test) add({ level: "fail", name: "api key", detail: test.error });
    else if (test.status === 200 && isObj(test.body)) {
      const b = test.body;
      add({
        level: "ok",
        name: "api key",
        detail: `accepted for project ${show(b.projectId)}, config version ${show(b.configVersion)}`,
      });
      add({
        level: b.redis === "ok" ? "ok" : "fail",
        name: "redis",
        detail: `redis ${show(b.redis)}, fail mode ${show(b.failMode)}, trusted proxy depth ${show(b.trustedProxyDepth)}`,
        ...(b.redis === "ok"
          ? {}
          : { hint: "Decisions are failing or running on your fail mode until Redis is back." }),
      });
      if (typeof b.serverTime === "string") {
        const skew = Math.abs(Date.parse(b.serverTime) - io.now());
        add({
          level: skew > 30_000 ? "warn" : "ok",
          name: "clock",
          detail: `this machine differs from the server by ${(skew / 1000).toFixed(1)}s`,
          ...(skew > 30_000
            ? { hint: "Fix the system clock; signed tokens and quota periods depend on it." }
            : {}),
        });
      }
      add({
        level: test.ms > SDK_BUDGET_MS ? "warn" : "ok",
        name: "latency",
        detail: `authenticated call took ${String(test.ms)} ms`,
        ...(test.ms > SDK_BUDGET_MS
          ? {
              hint: `The SDK gives each check ${String(SDK_BUDGET_MS)} ms by default. Measure from where your app runs, and raise timeoutMs if it stays above that.`,
            }
          : {}),
      });
    } else if (test.status === 401 || test.status === 403)
      add({
        level: "fail",
        name: "api key",
        detail: `rejected (${String(test.status)})`,
        hint: "Use the project's API key, not the ops token. Revoked or mistyped keys look the same from outside.",
      });
    else if (test.status === 429)
      add({
        level: "fail",
        name: "api key",
        detail: "this address is throttled for sending too many wrong keys",
        hint: "Wait a minute, then retry with the correct key.",
      });
    else
      add({ level: "fail", name: "api key", detail: `unexpected answer ${String(test.status)}` });
  }

  const fails = findings.filter((f) => f.level === "fail").length;
  const warns = findings.filter((f) => f.level === "warn").length;
  if (args.has("json")) {
    io.out(
      JSON.stringify({ ok: fails === 0, failures: fails, warnings: warns, findings }, null, 2),
    );
    return fails === 0 ? 0 : 1;
  }
  const tag: Record<Level, string> = { ok: "[ ok ]", warn: "[warn]", fail: "[FAIL]" };
  for (const f of findings) {
    io.out(`${tag[f.level]} ${f.name}: ${f.detail}`);
    if (f.hint !== undefined) io.out(`       ${f.hint}`);
  }
  io.out("");
  io.out(
    fails === 0
      ? `Healthy${warns > 0 ? ` with ${String(warns)} warning(s)` : ""}.`
      : `${String(fails)} problem(s) found.`,
  );
  return fails === 0 ? 0 : 1;
}
