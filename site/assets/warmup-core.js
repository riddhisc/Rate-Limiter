/* Warm-up logic with no page code in it, so it can be tested on its own (tests/site).
   The two free Render services sleep when idle. The site asks each one for /healthz as soon as a
   page opens, keeps trying for about a minute and a half, and reports what it finds. */

export const SERVICES = [
  { id: "api", name: "API", origin: "https://gatekeeper-api-f0xw.onrender.com" },
  { id: "dashboard", name: "Dashboard", origin: "https://gatekeeper-app.riddhichavan.com" },
];

export const BUDGET_MS = 90000; // stop trying after this long
export const SLOW_AFTER_MS = 3000; // an answer slower than this means the server was asleep
export const ATTEMPT_TIMEOUT_MS = 15000; // one request waits at most this long

const BACKOFF_MS = [1000, 2000, 3000, 5000, 8000];

/** Wait before retry number `attempt` (0 is the first retry): 1, 2, 3, 5, 8 seconds, then 10. */
export function backoffMs(attempt) {
  return attempt < BACKOFF_MS.length ? BACKOFF_MS[attempt] : 10000;
}

/** What to show for a service. `state` is "pending", "online" or "unreachable". */
export function describe(name, state, elapsedMs) {
  if (state === "online") return { kind: "online", text: `${name} online` };
  if (state === "unreachable") return { kind: "down", text: `${name} unreachable` };
  if (elapsedMs < SLOW_AFTER_MS) return { kind: "checking", text: `${name} checking` };
  const seconds = Math.floor(elapsedMs / 1000);
  return { kind: "waking", text: `${name} waking up (about a minute) · ${String(seconds)} s` };
}

/**
 * What the header chip for a service should do. A chip is shown only when a visitor needs to know
 * something: the server is waking up or it did not answer. While it is online, and during the
 * first moments of a check, nothing is shown, so a healthy header stays clean.
 * The visible text never contains the running seconds (a live region would read it out every
 * second); the seconds go in `title`, which is the hover text.
 */
export function chipView(name, state, elapsedMs) {
  const view = describe(name, state, elapsedMs);
  if (view.kind === "online" || view.kind === "checking") {
    return { visible: false, kind: view.kind, text: "", title: view.text };
  }
  if (view.kind === "down") {
    return {
      visible: true,
      kind: "down",
      text: `${name} unreachable`,
      title: `${name} did not answer. Try again in a minute`,
    };
  }
  return { visible: true, kind: "waking", text: `${name} waking up`, title: view.text };
}

/**
 * Ask `origin`/healthz until something answers or the budget is spent. The request is no-cors, so
 * the answer is opaque: any HTTP response counts as "reachable", a network failure or a timeout
 * counts as "not yet". Resolves to { state: "online" | "unreachable", elapsedMs }.
 * `fetchFn`, `now` and `sleep` are passed in so tests need no network and no real waiting.
 */
export async function probe(origin, options) {
  const fetchFn = options.fetchFn;
  const now = options.now;
  const sleep = options.sleep;
  const budget = options.budgetMs ?? BUDGET_MS;
  const attemptTimeout = options.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS;
  const started = now();
  for (let attempt = 0; ; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, attemptTimeout);
    try {
      await fetchFn(`${origin}/healthz`, {
        mode: "no-cors",
        cache: "no-store",
        credentials: "omit",
        signal: controller.signal,
      });
      return { state: "online", elapsedMs: now() - started };
    } catch {
      // asleep, starting up, offline or timed out: wait and try again while there is time left
    } finally {
      clearTimeout(timer);
    }
    const wait = backoffMs(attempt);
    if (now() - started + wait >= budget)
      return { state: "unreachable", elapsedMs: now() - started };
    await sleep(wait);
  }
}
