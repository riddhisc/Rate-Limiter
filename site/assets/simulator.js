import { simulateRule, syntheticTraffic } from "../core/simulate.js";

const $ = (id) => document.getElementById(id);

// The page has no inline handler (the content security policy forbids one): Enter in a field must not reload it.
$("f").addEventListener("submit", (event) => {
  event.preventDefault();
});
const num = (id, fallback) => {
  const v = Number($(id).value);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

function run() {
  const penalty = $("pen").checked
    ? { challengeAfter: 3, banAfter: 6, decayMs: 600000, banLadderMs: [30000, 120000] }
    : { challengeAfter: 0, banAfter: 0, decayMs: 600000, banLadderMs: [] };
  const rule = {
    id: "sim",
    routes: ["/"],
    algorithm: $("algo").value,
    limit: Math.floor(num("limit", 20)),
    windowMs: Math.floor(num("win", 10) * 1000),
    burst: Math.max(0, Math.floor(Number($("burst").value) || 0)),
    leaseTtlMs: 30000,
    penalty,
  };
  const traffic = syntheticTraffic($("pattern").value, {
    durationMs: 60000,
    subjects: Math.floor(num("subs", 3)),
    ratePerSecond: num("rate", 2),
  });
  let result;
  try {
    result = simulateRule(rule, traffic);
  } catch (e) {
    $("note").className = "note bad";
    $("note").textContent =
      "This rule is not valid: " + (e instanceof Error ? e.message : String(e));
    return;
  }
  const { decisions, summary } = result;
  const start = decisions.length ? decisions[0].atMs : 0;

  const tiles = [
    ["Requests", summary.total],
    ["Allowed", summary.allowed],
    ["Blocked", summary.blocked],
    ["Challenged", summary.challenged],
    [
      "First block",
      summary.firstBlockAtMs === null
        ? "never"
        : ((summary.firstBlockAtMs - start) / 1000).toFixed(1) + "s",
    ],
  ];
  const tilesBox = $("tiles");
  tilesBox.textContent = "";
  for (const [k, v] of tiles) {
    const tile = document.createElement("div");
    tile.className = "tile";
    const value = document.createElement("b");
    value.textContent = String(v);
    const label = document.createElement("span");
    label.textContent = k;
    tile.append(value, label);
    tilesBox.append(tile);
  }

  const secs = 60,
    buckets = Array.from({ length: secs }, () => ({ a: 0, b: 0, c: 0 }));
  for (const d of decisions) {
    const i = Math.min(secs - 1, Math.floor((d.atMs - start) / 1000));
    if (d.decision === "allow") buckets[i].a++;
    else if (d.decision === "challenge") buckets[i].c++;
    else buckets[i].b++;
  }
  const peak = Math.max(1, ...buckets.map((x) => x.a + x.b + x.c));
  const chart = $("chart");
  chart.textContent = "";
  for (const x of buckets) {
    const bar = document.createElement("div");
    bar.className = "bar";
    bar.title = `${x.a} allowed, ${x.b} blocked, ${x.c} challenged`;
    for (const [cls, n] of [
      ["a", x.a],
      ["c", x.c],
      ["b", x.b],
    ]) {
      const seg = document.createElement("i");
      seg.className = cls;
      seg.style.height = `${(n / peak) * 100}%`; // set through the style object: allowed by the content security policy
      bar.append(seg);
    }
    chart.append(bar);
  }

  const pct = summary.total === 0 ? 0 : Math.round((summary.blocked / summary.total) * 100);
  $("note").className = "note" + (pct > 50 ? " bad" : "");
  $("note").textContent =
    summary.blocked === 0
      ? "Nothing is blocked: this rule is looser than the traffic. Lower the limit to see it bite."
      : pct +
        "% of requests are blocked, starting " +
        ((summary.firstBlockAtMs - start) / 1000).toFixed(1) +
        " seconds in.";

  const rows = Object.entries(summary.perSubject).slice(0, 8);
  const body = $("rows");
  body.textContent = "";
  for (const [subject, v] of rows) {
    const tr = document.createElement("tr");
    for (const cell of [subject, v.allowed, v.blocked]) {
      const td = document.createElement("td");
      td.textContent = String(cell);
      tr.append(td);
    }
    body.append(tr);
  }
}

for (const el of document.querySelectorAll("#f select, #f input"))
  el.addEventListener("input", run);
run();
