/* The home page's "live from the running API" strip. It shows only numbers the API returned,
   and says "waking up" while the free server sleeps: nothing is ever filled in. */
import { agoText, stripView, summarize } from "./live-status-core.js";

const API = "https://gatekeeper-api-f0xw.onrender.com";
// The same public read-only key the Replay page uses: it can read the masked demo window and nothing else.
const READ_KEY = "gk_test_replay01_pN7LxAyOcCd3X74cjDdr5QEHUtgUr3A-";
const REFRESH_MS = 60000;

const box = document.getElementById("liveStrip");
if (box !== null) {
  const message = box.querySelector(".ls-message");
  const grid = box.querySelector(".ls-grid");
  const cells = {
    count: box.querySelector('[data-ls="count"]'),
    allowed: box.querySelector('[data-ls="allowed"]'),
    denied: box.querySelector('[data-ls="denied"]'),
    latest: box.querySelector('[data-ls="latest"]'),
  };
  let result;
  let timer;

  const render = () => {
    const apiState = window.gkStatus?.api ?? "pending";
    const view = stripView(apiState, result);
    box.dataset.state = view.kind;
    if (view.kind === "numbers") {
      const s = view.summary;
      cells.count.textContent = s.count.toLocaleString("en-US");
      cells.allowed.textContent = s.allowed.toLocaleString("en-US");
      cells.denied.textContent = (s.denied + s.challenged).toLocaleString("en-US");
      cells.latest.textContent = agoText(s.latestAgoSeconds);
      grid.hidden = false;
      message.hidden = true;
    } else {
      message.textContent = view.message;
      message.hidden = false;
      grid.hidden = true;
    }
  };

  const load = async () => {
    try {
      const res = await fetch(`${API}/v1/decisions/recent?limit=500`, {
        headers: { authorization: `Bearer ${READ_KEY}` },
        credentials: "omit",
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 429) result = { error: "busy" };
      else if (!res.ok) result = { error: "failed" };
      else {
        const data = await res.json();
        result = { summary: summarize(data.decisions, Date.now()) };
      }
    } catch {
      result = { error: "failed" };
    }
    render();
  };

  const schedule = () => {
    clearInterval(timer);
    timer = setInterval(() => {
      if (document.visibilityState === "visible" && window.gkStatus?.api === "online") void load();
    }, REFRESH_MS);
  };

  render();
  const start = () => {
    void load();
    schedule();
  };
  if (window.gkStatus?.api === "online") start();
  window.addEventListener("gk:status", (event) => {
    if (event.detail.id !== "api") return;
    render();
    if (event.detail.state === "online") start();
  });
}
