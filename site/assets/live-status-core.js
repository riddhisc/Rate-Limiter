/* The numbers on the home page's live status strip, worked out from the API's public
   /v1/decisions/recent window. No page code here, so it can be tested on its own (tests/site). */

/** "just now", "12 s ago", "3 min ago", "2 h ago". */
export function agoText(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "just now";
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${String(Math.floor(seconds))} s ago`;
  if (seconds < 3600) return `${String(Math.floor(seconds / 60))} min ago`;
  return `${String(Math.floor(seconds / 3600))} h ago`;
}

/**
 * Counts what the window holds. `decisions` is the array from the API (newest first, each with a
 * numeric `ts` in milliseconds and a `decision` of allow, deny or challenge). Anything that is not
 * an object with a numeric `ts` is ignored rather than guessed at.
 */
export function summarize(decisions, nowMs) {
  const rows = Array.isArray(decisions)
    ? decisions.filter((d) => typeof d === "object" && d !== null && Number.isFinite(d.ts))
    : [];
  let allowed = 0;
  let denied = 0;
  let challenged = 0;
  let newest = -Infinity;
  let oldest = Infinity;
  for (const d of rows) {
    if (d.decision === "allow") allowed += 1;
    else if (d.decision === "challenge") challenged += 1;
    else denied += 1;
    if (d.ts > newest) newest = d.ts;
    if (d.ts < oldest) oldest = d.ts;
  }
  const count = rows.length;
  return {
    count,
    allowed,
    denied,
    challenged,
    latestAgoSeconds: count === 0 ? null : Math.max(0, Math.round((nowMs - newest) / 1000)),
    windowSeconds: count === 0 ? 0 : Math.round((newest - oldest) / 1000),
  };
}

/** What the strip shows for an API state ("pending", "online", "unreachable") and a fetch result. */
export function stripView(apiState, result) {
  if (apiState === "pending")
    return { kind: "waking", message: "Waking up. The free server can take about a minute." };
  if (apiState === "unreachable")
    return { kind: "down", message: "The API is not answering right now." };
  if (result === undefined) return { kind: "loading", message: "Loading the latest checks." };
  if (result.error === "busy")
    return { kind: "busy", message: "The live demo is busy. Numbers return in a minute." };
  if (result.error !== undefined)
    return { kind: "down", message: "Could not load the latest checks." };
  if (result.summary.count === 0)
    return { kind: "empty", message: "No checks yet. Try the live demo, then come back." };
  return { kind: "numbers", summary: result.summary };
}
