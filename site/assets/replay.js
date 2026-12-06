import { simulateRule } from "../core/simulate.js";

const rp = (id) => document.getElementById(id);
const MAX_EVENTS = 50000;
const API = "https://gatekeeper-api-f0xw.onrender.com";
// Public read-only key: scope decisions:read, demo project only. It cannot call /v1/check.
const READ_KEY = "gk_test_replay01_pN7LxAyOcCd3X74cjDdr5QEHUtgUr3A-";
// How many real decisions the current log came from (0 when the log is sample, uploaded or typed).
let liveCount = 0;

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleLog() {
  const rnd = mulberry32(7);
  const base = Date.UTC(2026, 0, 15, 12, 0, 0),
    span = 300000,
    rows = [];
  for (let i = 1; i <= 24; i++) {
    const c = "user-" + String(i).padStart(3, "0");
    for (let t = rnd() * 20000; t < span; t += 10000 + rnd() * 20000) rows.push([t, c]);
  }
  for (const c of ["api-key-acme", "api-key-globex", "api-key-initech", "api-key-hooli"]) {
    for (let t = rnd() * 4000; t < span; t += 3000 + rnd() * 2000) rows.push([t, c]);
  }
  for (const c of ["ip-203.0.113.7", "ip-198.51.100.22"]) {
    for (let t = rnd() * 1000; t < span; t += 400 + rnd() * 200) rows.push([t, c]);
  }
  for (let t = 120000; t < 180000; t += 200 + rnd() * 100) rows.push([t, "ip-192.0.2.99"]);
  rows.sort((x, y) => x[0] - y[0]);
  return (
    "# time, client\n" +
    rows.map(([ms, c]) => new Date(base + ms).toISOString() + ", " + c).join("\n")
  );
}

const LINE =
  /^\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d+(?:\.\d+)?)\s*[,\t; ]\s*([^,\t; ]+)/;

function parseLog(text) {
  const events = [];
  let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = LINE.exec(line);
    if (!m) {
      skipped++;
      continue;
    }
    let ms;
    if (/^\d+(\.\d+)?$/.test(m[1])) {
      const n = Number(m[1]);
      ms = n > 1e11 ? n : n * 1000;
    } else {
      const iso = m[1].replace(" ", "T");
      ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : iso + "Z");
    }
    if (!Number.isFinite(ms)) {
      skipped++;
      continue;
    }
    events.push({ atMs: ms, subject: m[2] });
  }
  return { events, skipped };
}

function ruleFrom(p, id) {
  const on = rp(p + "-pen").checked;
  return {
    id,
    routes: ["/"],
    algorithm: rp(p + "-algo").value,
    limit: Math.max(1, Math.floor(Number(rp(p + "-limit").value) || 1)),
    windowMs: Math.max(1000, Math.floor((Number(rp(p + "-win").value) || 60) * 1000)),
    burst: 0,
    leaseTtlMs: 30000,
    penalty: on
      ? { challengeAfter: 3, banAfter: 6, decayMs: 600000, banLadderMs: [30000, 120000] }
      : { challengeAfter: 0, banAfter: 0, decayMs: 600000, banLadderMs: [] },
  };
}

const pct = (n, d) => (d === 0 ? "0%" : Math.round((n / d) * 1000) / 10 + "%");

function tiles(el, summary) {
  const clients = Object.values(summary.perSubject).filter((v) => v.blocked > 0).length;
  el.textContent = "";
  [
    ["Blocked", summary.blocked],
    ["Share blocked", pct(summary.blocked, summary.total)],
    ["Clients hit", clients],
  ].forEach(([k, v]) => {
    const d = document.createElement("div");
    d.className = "tile";
    const b = document.createElement("b");
    b.textContent = String(v);
    const s = document.createElement("span");
    s.textContent = k;
    d.appendChild(b);
    d.appendChild(s);
    el.appendChild(d);
  });
}

function td(tr, text) {
  const c = document.createElement("td");
  c.textContent = text;
  tr.appendChild(c);
  return c;
}

function compare() {
  const { events: all, skipped } = parseLog(rp("rpLog").value);
  const events = all.length > MAX_EVENTS ? all.slice(0, MAX_EVENTS) : all;
  let info =
    events.length.toLocaleString() +
    " requests, " +
    new Set(events.map((e) => e.subject)).size +
    " clients";
  if (skipped > 0) info += ". " + skipped + " line" + (skipped === 1 ? "" : "s") + " skipped";
  if (all.length > MAX_EVENTS)
    info += ". Only the first " + MAX_EVENTS.toLocaleString() + " were used";
  rp("rpInfo").textContent =
    events.length === 0
      ? "Time can be an ISO date, or Unix seconds or milliseconds. Extra columns are ignored."
      : info + ".";
  if (events.length === 0) {
    rp("rpOut").hidden = true;
    return;
  }
  const src = rp("rpSource");
  src.hidden = liveCount === 0;
  if (liveCount > 0)
    src.textContent =
      "Using the last " +
      liveCount.toLocaleString() +
      " real decisions from the live demo (clients masked: IPv4 shown as /24, other identifiers hashed).";

  let a, b;
  try {
    a = simulateRule(ruleFrom("rpA", "current"), events);
    b = simulateRule(ruleFrom("rpB", "draft"), events);
  } catch (e) {
    rp("rpOut").hidden = false;
    rp("rpNote").className = "note bad";
    rp("rpNote").textContent =
      "A rule is not valid: " + (e instanceof Error ? e.message : String(e));
    return;
  }

  const peak = new Map();
  for (const e of events) {
    const m = peak.get(e.subject) ?? new Map();
    const k = Math.floor(e.atMs / 60000);
    m.set(k, (m.get(k) ?? 0) + 1);
    peak.set(e.subject, m);
  }
  const rows = Object.keys(a.summary.perSubject).map((c) => {
    const ca = a.summary.perSubject[c],
      cb = b.summary.perSubject[c];
    return {
      c,
      n: ca.allowed + ca.blocked,
      peak: Math.max(...peak.get(c).values()),
      ba: ca.blocked,
      bb: cb.blocked,
    };
  });
  const added = rows.filter((r) => r.bb > 0 && r.ba === 0).length;
  const freed = rows.filter((r) => r.ba > 0 && r.bb === 0).length;
  rows.sort(
    (x, y) =>
      Number(y.bb > 0 && y.ba === 0) - Number(x.bb > 0 && x.ba === 0) ||
      y.bb - y.ba - (x.bb - x.ba) ||
      y.bb - x.bb,
  );

  rp("rpOut").hidden = false;
  const note = rp("rpNote");
  if (added > 0) {
    note.className = "note bad";
    note.textContent =
      added +
      " client" +
      (added === 1 ? "" : "s") +
      " would be blocked by the draft that " +
      (added === 1 ? "is" : "are") +
      " not blocked today. Check their peak requests per minute below: if that looks like normal use, the draft is too strict.";
  } else if (freed > 0) {
    note.className = "note";
    note.textContent =
      "The draft blocks no new clients, and " +
      freed +
      " client" +
      (freed === 1 ? "" : "s") +
      " blocked today would get through. Make sure that is what you want.";
  } else {
    note.className = "note";
    note.textContent =
      "The draft affects the same clients as today's rule. Overall it blocks " +
      pct(b.summary.blocked, b.summary.total) +
      " of requests, against " +
      pct(a.summary.blocked, a.summary.total) +
      " now.";
  }
  tiles(rp("rpTilesA"), a.summary);
  tiles(rp("rpTilesB"), b.summary);

  const body = rp("rpRows");
  body.textContent = "";
  for (const r of rows.slice(0, 12)) {
    const tr = document.createElement("tr");
    td(tr, r.c);
    td(tr, String(r.n));
    td(tr, String(r.peak));
    td(tr, String(r.ba));
    td(tr, String(r.bb));
    const fx = td(tr, "");
    const s = document.createElement("span");
    const d = r.bb > 0 && r.ba === 0 ? "new" : r.ba > 0 && r.bb === 0 ? "less" : "same";
    s.className = "fx " + d;
    s.textContent =
      d === "new"
        ? "Newly blocked"
        : d === "less"
          ? "No longer blocked"
          : r.bb > 0
            ? "Blocked either way"
            : "Not blocked";
    fx.appendChild(s);
    body.appendChild(tr);
  }
  rp("rpFoot").textContent =
    rows.length > 12
      ? "Showing the 12 clients most affected by the change, out of " + rows.length + "."
      : "";
}

function say(text) {
  const m = rp("rpLiveMsg");
  m.textContent = text;
  m.hidden = text === "";
}

function useSample() {
  liveCount = 0;
  rp("rpLog").value = sampleLog();
  compare();
}

// Real decisions come back newest first, with masked clients. Turn them into the same
// "time, client" lines the replay engine already reads.
function toLog(decisions) {
  return (
    "# time, client (live demo, clients masked)\n" +
    decisions
      .slice()
      .sort((x, y) => x.ts - y.ts)
      .map((d) => d.time + ", " + d.client)
      .join("\n")
  );
}

async function loadLive() {
  const btn = rp("rpLive");
  btn.disabled = true;
  say(
    "Asking the live demo for recent traffic. If the free server is asleep this can take about a minute.",
  );
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    const res = await fetch(API + "/v1/decisions/recent?limit=500", {
      headers: { authorization: "Bearer " + READ_KEY },
      signal: ctrl.signal,
    });
    if (res.status === 429) {
      useSample();
      say(
        "The live demo is busy right now, so sample traffic is loaded instead. Try again in a minute.",
      );
      return;
    }
    if (!res.ok) throw new Error("status " + res.status);
    const data = await res.json();
    const list = Array.isArray(data.decisions) ? data.decisions : [];
    if (list.length === 0) {
      useSample();
      say(
        "No recent live traffic yet (the demo server may have just restarted), so sample traffic is loaded instead. Try the live demo page first, then come back.",
      );
      return;
    }
    rp("rpLog").value = toLog(list);
    liveCount = list.length;
    say("");
    compare();
  } catch {
    useSample();
    say(
      ctrl.signal.aborted
        ? "The free demo server did not wake up in time, so sample traffic is loaded instead. Try again in a minute."
        : "Could not reach the live demo right now, so sample traffic is loaded instead.",
    );
  } finally {
    clearTimeout(timer);
    btn.disabled = false;
  }
}

rp("rpSample").addEventListener("click", () => {
  say("");
  useSample();
});
rp("rpLive").addEventListener("click", loadLive);
rp("rpClear").addEventListener("click", () => {
  liveCount = 0;
  say("");
  rp("rpLog").value = "";
  compare();
});
rp("rpRun").addEventListener("click", compare);
rp("rpUp").addEventListener("click", () => rp("rpFile").click());
rp("rpFile").addEventListener("change", () => {
  const f = rp("rpFile").files && rp("rpFile").files[0];
  if (!f) return;
  if (f.size > 8 * 1024 * 1024) {
    rp("rpInfo").textContent = "That file is over 8 MB. Use a smaller sample.";
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    liveCount = 0;
    say("");
    rp("rpLog").value = String(reader.result);
    compare();
  };
  reader.readAsText(f);
});
let timer = 0;
const later = () => {
  clearTimeout(timer);
  timer = setTimeout(compare, 250);
};
for (const el of document.querySelectorAll("#replay .rp-rule select, #replay .rp-rule input"))
  el.addEventListener("input", later);
rp("rpLog").addEventListener("input", () => {
  liveCount = 0; // edited by hand: no longer purely live data
  later();
});
