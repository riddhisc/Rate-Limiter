import { simulateRule } from "../core/simulate.js";

const $ = (id) => document.getElementById(id);
const START = Date.UTC(2026, 0, 15, 12, 0, 0);
const DUR = 60000;

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pad = (n, w = 2) => String(n).padStart(w, "0");

function legitUsers(n, rnd, minGap, maxGap, prefix = "u") {
  const out = [];
  for (let i = 1; i <= n; i++) {
    for (let t = rnd() * minGap; t < DUR; t += minGap + rnd() * (maxGap - minGap)) {
      out.push({
        atMs: START + t,
        ip: "ip-" + prefix + pad(i),
        account: "acct-" + prefix + pad(i),
        kind: "legit",
      });
    }
  }
  return out;
}

const SCEN = {
  guess: {
    intro:
      "One attacker guesses passwords for one account, twice a second, from one address. The account's real owner logs in twice during the minute.",
    modes: [
      ["ip", "Address"],
      ["account", "Account"],
      ["both", "Address and account (two checks)"],
    ],
    mode: "ip",
    limit: 5,
    lesson:
      "Both a per-address and a per-account limit stop this. But limiting by account also locks the real owner out, because the attacker uses up the account's allowance. A challenge (a quick check that the user is human) is kinder than a hard block for accounts.",
    gen() {
      const rnd = mulberry32(3);
      const ev = legitUsers(25, rnd, 15000, 25000);
      for (const t of [20000, 45000])
        ev.push({ atMs: START + t, ip: "ip-victim", account: "acct-victim", kind: "legit" });
      for (let t = 5000; t < DUR; t += 500)
        ev.push({
          atMs: START + t,
          ip: "ip-attacker",
          account: "acct-victim",
          kind: "attack",
        });
      return ev;
    },
  },
  stuffing: {
    intro:
      "Bots try stolen passwords on 20 accounts from 400 different addresses, only three tries per address. Five of the account owners log in during the minute.",
    modes: [
      ["ip", "Address"],
      ["account", "Account"],
      ["both", "Address and account (two checks)"],
    ],
    mode: "ip",
    limit: 5,
    lesson:
      "A limit by address never triggers, because each address stays under it. The accounts are what is under attack, so count attempts per account. Account limits have a price: owners of attacked accounts can be blocked too, so pair them with a challenge.",
    gen() {
      const rnd = mulberry32(5);
      const ev = legitUsers(25, rnd, 15000, 25000);
      for (let k = 1; k <= 20; k++) {
        for (let j = 0; j < 60; j++) {
          const bot = (k * 60 + j) % 400;
          ev.push({
            atMs: START + j * 1000 + k * 40 + rnd() * 20,
            ip: "ip-bot-" + pad(bot, 3),
            account: "acct-target" + pad(k),
            kind: "attack",
          });
        }
      }
      for (let k = 1; k <= 5; k++)
        ev.push({
          atMs: START + 30000 + k * 700,
          ip: "ip-owner" + pad(k),
          account: "acct-target" + pad(k),
          kind: "legit",
        });
      return ev;
    },
  },
  scraper: {
    intro:
      "One customer pulls data at 20 requests a second. Thirty normal customers make about 12 requests a minute each.",
    modes: [["key", "API key"]],
    mode: "key",
    limit: 60,
    toggle: "The scraper spreads the load over 20 stolen keys",
    lesson:
      "A per-key limit stops one greedy key, but 20 keys at one request a second each all stay under it. To catch that, count per customer or per plan across all of its keys, or watch for many new keys from one source.",
    gen(spread) {
      const rnd = mulberry32(9);
      const ev = [];
      for (let i = 1; i <= 30; i++) {
        for (let t = rnd() * 5000; t < DUR; t += 4000 + rnd() * 2000)
          ev.push({
            atMs: START + t,
            ip: "key-u" + pad(i),
            account: "key-u" + pad(i),
            kind: "legit",
          });
      }
      if (spread) {
        for (let k = 1; k <= 20; k++)
          for (let t = k * 40; t < DUR; t += 1000)
            ev.push({
              atMs: START + t,
              ip: "key-stolen" + pad(k),
              account: "key-stolen" + pad(k),
              kind: "attack",
            });
      } else {
        for (let t = 0; t < DUR; t += 50)
          ev.push({
            atMs: START + t,
            ip: "key-scraper",
            account: "key-scraper",
            kind: "attack",
          });
      }
      return ev;
    },
  },
  flood: {
    intro:
      "100 requests a second hit your login route for a minute. Real users keep logging in as normal.",
    modes: [["ip", "Address"]],
    mode: "ip",
    limit: 5,
    toggle: "The flood comes from a botnet of 500 addresses",
    lesson:
      "A limit turns the flood into cheap 'no' answers, and it can slow a botnet, but every request still reaches Gatekeeper and your front door. A CDN or WAF in front absorbs the flood before it gets that far, and Gatekeeper then handles the smarter, slower abuse.",
    gen(botnet) {
      const rnd = mulberry32(13);
      const ev = legitUsers(25, rnd, 15000, 25000);
      if (botnet) {
        for (let i = 0; i < 500; i++)
          for (let t = i * 10; t < DUR; t += 5000)
            ev.push({
              atMs: START + t,
              ip: "ip-bot-" + pad(i, 3),
              account: "acct-x" + i,
              kind: "attack",
            });
      } else {
        for (let t = 0; t < DUR; t += 10)
          ev.push({ atMs: START + t, ip: "ip-attacker", account: "acct-x", kind: "attack" });
      }
      return ev;
    },
  },
  ddos: {
    intro: "Enough junk traffic to fill your internet connection before any request is even read.",
    none: "Gatekeeper cannot help here. It decides about requests that arrive, and a network flood fills the pipe before that. This is stopped upstream, by a CDN or your cloud provider's DDoS protection. Knowing where your tool ends is part of a good defence.",
  },
};

const st = { s: "guess", mode: "ip", limit: 5, toggle: false };

function ruleFor(limit, pen) {
  return {
    id: "lab",
    routes: ["/"],
    algorithm: "sliding_window_counter",
    limit: Math.max(1, Math.floor(limit)),
    windowMs: 60000,
    burst: 0,
    leaseTtlMs: 30000,
    penalty: pen
      ? { challengeAfter: 3, banAfter: 6, decayMs: 600000, banLadderMs: [30000, 120000] }
      : { challengeAfter: 0, banAfter: 0, decayMs: 600000, banLadderMs: [] },
  };
}

function evaluate(events, mode, rule) {
  const final = events.map(() => true);
  const pass = (idxs, key) => {
    const evs = idxs.map((i) => ({ atMs: events[i].atMs, subject: key(events[i]) }));
    const { decisions } = simulateRule(rule, evs);
    idxs.forEach((i, j) => {
      if (decisions[j].decision !== "allow") final[i] = false;
    });
  };
  const all = events.map((_, i) => i);
  if (mode === "both") {
    pass(all, (e) => e.ip);
    pass(
      all.filter((i) => final[i]),
      (e) => e.account,
    );
  } else {
    pass(all, mode === "account" ? (e) => e.account : (e) => e.ip);
  }
  return final;
}

function tile(k, v) {
  const d = document.createElement("div");
  d.className = "tile";
  const b = document.createElement("b");
  b.textContent = String(v);
  const s = document.createElement("span");
  s.textContent = k;
  d.appendChild(b);
  d.appendChild(s);
  return d;
}

function syncControls() {
  const sc = SCEN[st.s];
  document
    .querySelectorAll("#alTabs .tab")
    .forEach((b) => b.classList.toggle("on", b.dataset.s === st.s));
  $("alIntro").textContent = sc.intro;
  const none = !!sc.none;
  $("alBody").hidden = none;
  $("alNone").hidden = !none;
  if (none) {
    $("alNoneNote").textContent = sc.none;
    return;
  }
  const mode = $("alMode");
  mode.textContent = "";
  for (const [v, label] of sc.modes) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    mode.appendChild(o);
  }
  mode.value = st.mode;
  mode.disabled = sc.modes.length === 1;
  $("alLimit").value = String(st.limit);
  $("alToggleWrap").hidden = !sc.toggle;
  $("alToggleLabel").textContent = sc.toggle ?? "";
  $("alToggle").checked = st.toggle;
  $("alLesson").textContent = sc.lesson;
}

function run() {
  const sc = SCEN[st.s];
  if (sc.none) return;
  const events = sc.gen(st.toggle).sort((a, b) => a.atMs - b.atMs);
  let final;
  try {
    final = evaluate(events, st.mode, ruleFor(st.limit, $("alPen").checked));
  } catch (e) {
    $("alNote").className = "note bad";
    $("alNote").textContent =
      "That setting is not valid: " + (e instanceof Error ? e.message : String(e));
    return;
  }

  let attack = 0,
    through = 0,
    legit = 0,
    legitBlocked = 0;
  const b = Array.from({ length: 60 }, () => ({ stop: 0, thru: 0, legit: 0, coll: 0 }));
  events.forEach((e, i) => {
    const sec = Math.min(59, Math.floor((e.atMs - START) / 1000));
    if (e.kind === "attack") {
      attack++;
      if (final[i]) {
        through++;
        b[sec].thru++;
      } else b[sec].stop++;
    } else {
      legit++;
      if (final[i]) b[sec].legit++;
      else {
        legitBlocked++;
        b[sec].coll++;
      }
    }
  });

  const tiles = $("alTiles");
  tiles.textContent = "";
  tiles.appendChild(tile("Attack requests", attack.toLocaleString("en-US")));
  tiles.appendChild(
    tile(
      "Got through",
      through.toLocaleString("en-US") + " (" + Math.round((through / attack) * 100) + "%)",
    ),
  );
  tiles.appendChild(tile("Stopped", (attack - through).toLocaleString("en-US")));
  tiles.appendChild(tile("Real requests blocked", legitBlocked + " of " + legit));

  const peak = Math.max(1, ...b.map((x) => x.stop + x.thru + x.legit + x.coll));
  const chart = $("alChart");
  chart.textContent = "";
  for (const x of b) {
    const bar = document.createElement("div");
    bar.className = "bar";
    bar.title = `${x.stop} attack stopped, ${x.thru} attack through, ${x.legit} real allowed, ${x.coll} real blocked`;
    for (const [cls, n] of [
      ["k-legit", x.legit],
      ["k-coll", x.coll],
      ["k-thru", x.thru],
      ["k-stop", x.stop],
    ]) {
      const seg = document.createElement("i");
      seg.className = cls;
      seg.style.height = `${(n / peak) * 100}%`; // set through the style object: allowed by the content security policy
      bar.append(seg);
    }
    chart.append(bar);
  }

  const note = $("alNote");
  const pct = Math.round((through / attack) * 100);
  if (pct > 50) {
    note.className = "note bad";
    note.textContent =
      "Most of the attack gets through: " +
      through.toLocaleString("en-US") +
      " of " +
      attack.toLocaleString("en-US") +
      " attempts. This rule does not match how the attack works.";
  } else if (legitBlocked > 0) {
    note.className = "note warn";
    note.textContent =
      "The attack is mostly stopped (" +
      (100 - pct) +
      "%), but " +
      legitBlocked +
      " real request" +
      (legitBlocked === 1 ? " was" : "s were") +
      " blocked too. Check the amber bars: this rule hurts real users.";
  } else {
    note.className = "note";
    note.textContent =
      "The attack is mostly stopped (" + (100 - pct) + "%) and no real user was blocked.";
  }
}

document.querySelectorAll("#alTabs .tab").forEach((btn) =>
  btn.addEventListener("click", () => {
    st.s = btn.dataset.s;
    const sc = SCEN[st.s];
    if (!sc.none) {
      st.mode = sc.mode;
      st.limit = sc.limit;
      st.toggle = false;
    }
    syncControls();
    run();
  }),
);
$("alMode").addEventListener("input", () => {
  st.mode = $("alMode").value;
  run();
});
$("alLimit").addEventListener("input", () => {
  st.limit = Number($("alLimit").value) || 1;
  run();
});
$("alPen").addEventListener("input", run);
$("alToggle").addEventListener("input", () => {
  st.toggle = $("alToggle").checked;
  run();
});
syncControls();
run();
