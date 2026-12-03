#!/usr/bin/env node
// Usage: node scripts/attack.mjs <login|ai|status> [count] [baseUrl]
// Sends requests from one "client" and prints what Gatekeeper decided for each.
const [target = "login", countArg = "12", base = "http://localhost:3000"] = process.argv.slice(2);
const count = Number(countArg);
const fakeClientIp = process.env.ATTACK_IP ?? "203.0.113.50"; // pretend proxy sets this

const requests = {
  login: () =>
    fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": fakeClientIp },
      body: JSON.stringify({ email: "demo@example.com", password: "guess" + Math.random() }),
    }),
  ai: () =>
    fetch(`${base}/api/ai/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": fakeClientIp,
        "x-demo-user": "u_attacker",
      },
      body: JSON.stringify({ prompt: "write me a novel" }),
    }),
  status: () =>
    fetch(`${base}/api/public/status`, { headers: { "x-forwarded-for": fakeClientIp } }),
};
if (!requests[target]) {
  console.error("target must be login, ai or status");
  process.exit(1);
}

let allowed = 0,
  blocked = 0;
console.log("#   status  remaining  retry-after  source     note");
for (let i = 1; i <= count; i++) {
  const t0 = performance.now();
  const res = await requests[target]().catch((e) => ({
    status: 0,
    headers: new Headers(),
    error: e,
  }));
  const ms = Math.round(performance.now() - t0);
  const blockedByGk = res.status === 429 || res.status === 503;
  blockedByGk ? blocked++ : allowed++;
  const h = (n) => res.headers.get(n) ?? "-";
  const note =
    res.status === 0
      ? "network error"
      : h("x-gatekeeper-challenge") !== "-"
        ? "challenge required"
        : blockedByGk
          ? "BLOCKED"
          : "";
  console.log(
    `${String(i).padEnd(3)} ${String(res.status).padEnd(7)} ${h("ratelimit-remaining").padEnd(10)} ${h("retry-after").padEnd(12)} ${h("x-gatekeeper-source").padEnd(10)} ${note} (${ms}ms)`,
  );
}
console.log(`\nreached the app: ${allowed}   blocked by Gatekeeper: ${blocked}`);
