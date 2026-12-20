import { API_ORIGIN } from "./config.js";

(function () {
  /* live demo */
  var API = API_ORIGIN;
  var DEMO_KEY = "gk_test_demo0001_oQj7AM0Z9OIt6BgcnRE1uTUYWhmf2SCd"; // public demo key: can only call the demo project
  var rows = document.getElementById("resRows");
  var table = document.getElementById("res");
  var hint = document.getElementById("resHint");
  var wake = document.getElementById("wake");
  var pips = document.querySelectorAll("#meter .pip");
  var meterText = document.getElementById("meterText");
  var buttons = ["send1", "send6", "clear"].map(function (id) {
    return document.getElementById(id);
  });
  var count = 0;

  function visitor() {
    var id = "visitor-" + Math.random().toString(36).slice(2, 10);
    try {
      var saved = sessionStorage.getItem("gk-visitor");
      if (saved) return saved;
      sessionStorage.setItem("gk-visitor", id);
    } catch {
      /* storage blocked: a fresh id per page load is fine */
    }
    return id;
  }
  var who = visitor();

  function setMeter(left, limit, blocked) {
    var used = Math.max(0, Math.min(pips.length, limit - left));
    pips.forEach(function (p, i) {
      p.classList.toggle("used", i < used && !blocked);
      p.classList.toggle("blocked", !!blocked);
    });
    meterText.textContent = blocked ? "Blocked until reset" : left + " of " + limit + " left";
  }

  function cell(tr, text) {
    var td = document.createElement("td");
    td.textContent = text;
    tr.appendChild(td);
    return td;
  }

  function addRow(decision, left, note, ms) {
    count += 1;
    table.hidden = false;
    hint.hidden = true;
    var tr = document.createElement("tr");
    cell(tr, String(count));
    var d = cell(tr, "");
    var tag = document.createElement("span");
    tag.className =
      "tag " + (decision === "allow" ? "allow" : decision === "challenge" ? "challenge" : "deny");
    tag.textContent =
      decision === "allow" ? "Allowed" : decision === "challenge" ? "Challenge" : "Blocked";
    d.appendChild(tag);
    cell(tr, left);
    cell(tr, note);
    cell(tr, ms + " ms");
    rows.appendChild(tr);
  }

  async function sendOne() {
    var ctrl = new AbortController();
    var abort = setTimeout(function () {
      ctrl.abort();
    }, 100000);
    var slow = setTimeout(function () {
      wake.hidden = false;
    }, 3000);
    var started = performance.now();
    try {
      var res = await fetch(API + "/v1/check", {
        method: "POST",
        headers: { authorization: "Bearer " + DEMO_KEY, "content-type": "application/json" },
        body: JSON.stringify({
          subject: { type: "user", value: who },
          route: "/api/login",
          method: "POST",
        }),
        signal: ctrl.signal,
      });
      var ms = Math.round(performance.now() - started);
      var body = await res.json();
      if (!res.ok) {
        addRow("deny", "-", "HTTP " + res.status + " " + (body.code || body.title || ""), ms);
        return;
      }
      var note =
        body.decision === "allow"
          ? "within the limit"
          : body.retryAfterMs > 0
            ? "retry in " + Math.ceil(body.retryAfterMs / 1000) + " s"
            : String(body.reason || "");
      addRow(body.decision, String(body.remaining) + " of " + String(body.limit), note, ms);
      if (typeof body.limit === "number" && typeof body.remaining === "number") {
        setMeter(body.remaining, body.limit, body.decision !== "allow");
      }
    } catch {
      addRow(
        "deny",
        "-",
        "Could not reach the API. Try again in a moment.",
        Math.round(performance.now() - started),
      );
    } finally {
      clearTimeout(abort);
      clearTimeout(slow);
      wake.hidden = true;
    }
  }

  function busy(on) {
    buttons.forEach(function (b) {
      b.disabled = on;
    });
  }
  document.getElementById("send1").addEventListener("click", async function () {
    busy(true);
    await sendOne();
    busy(false);
  });
  document.getElementById("send6").addEventListener("click", async function () {
    busy(true);
    for (var i = 0; i < 6; i++) await sendOne();
    busy(false);
  });
  document.getElementById("clear").addEventListener("click", function () {
    rows.textContent = "";
    table.hidden = true;
    hint.hidden = false;
    count = 0;
  });
  /* demo video: click anywhere on it to play; native controls appear once it is playing */
  var video = document.getElementById("demoVideo");
  var playBtn = document.getElementById("demoPlay");
  if (video && playBtn) {
    playBtn.addEventListener("click", function () {
      video.controls = true;
      playBtn.hidden = true;
      var started = video.play();
      if (started && started.catch)
        started.catch(function () {
          playBtn.hidden = false;
        });
    });
    video.addEventListener("ended", function () {
      video.controls = false;
      playBtn.hidden = false;
    });
  }
  /* "try it" section: OS tabs and the address box (textContent only, nothing is sent anywhere) */
  var osTabs = document.querySelectorAll("[data-os]");
  var osPanels = document.querySelectorAll("[data-os-panel]");
  osTabs.forEach(function (tab) {
    tab.addEventListener("click", function () {
      var os = tab.getAttribute("data-os");
      osTabs.forEach(function (t) {
        var on = t === tab;
        t.classList.toggle("on", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
      });
      osPanels.forEach(function (p) {
        p.hidden = p.getAttribute("data-os-panel") !== os;
      });
    });
  });
  var siteUrl = document.getElementById("siteUrl");
  var siteCmd = document.getElementById("siteCmd");
  var siteCmdPs = document.getElementById("siteCmdPs");
  if (siteUrl && siteCmd && siteCmdPs) {
    var fill = function () {
      var v = siteUrl.value.trim();
      var ok = /^https?:\/\/[^\s"'`$\\]+$/.test(v);
      var url = ok ? v : "http://localhost:3000/api/login";
      siteUrl.setAttribute("aria-invalid", ok || v === "" ? "false" : "true");
      siteCmd.textContent =
        'for i in 1 2 3 4 5 6 7 8; do\n  curl -s -o /dev/null -w "%{http_code}\\n" -X POST ' +
        url +
        "\ndone";
      siteCmdPs.textContent =
        '1..8 | ForEach-Object {\n  try { (Invoke-WebRequest -Method Post -UseBasicParsing -Uri "' +
        url +
        '").StatusCode }\n  catch { [int]$_.Exception.Response.StatusCode }\n}';
    };
    siteUrl.addEventListener("input", fill);
  }
})();
