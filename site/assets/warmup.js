/* Wakes the two free Render services (API and dashboard) in the background. A header chip appears
   only while a service is waking up or did not answer, and goes away once it is online, so a
   healthy header shows nothing. It never blocks the page, sets no cookies and stores nothing.
   Other scripts can read window.gkStatus or listen for the "gk:status" event. */
import { SERVICES, chipView, describe, probe } from "./warmup-core.js";

const status = {};
window.gkStatus = status;

const chipsBox = document.createElement("div");
chipsBox.className = "chips";
chipsBox.setAttribute("role", "status");
chipsBox.setAttribute("aria-label", "Live services");
const chips = new Map();

for (const service of SERVICES) {
  status[service.id] = "pending";
  const chip = document.createElement("span");
  chip.className = "chip";
  chip.hidden = true;
  chip.dataset.service = service.id;
  const dot = document.createElement("span");
  dot.className = "dot";
  const text = document.createElement("span");
  text.className = "chip-text";
  chip.append(dot, text);
  chipsBox.append(chip);
  chips.set(service.id, { chip, text, started: Date.now(), done: false });
}

const slot = document.querySelector(".nav-actions");
if (slot !== null) slot.prepend(chipsBox);

function paint(service) {
  const entry = chips.get(service.id);
  const state = status[service.id];
  const elapsed = Date.now() - entry.started;
  const view = describe(service.name, state, elapsed);
  const chip = chipView(service.name, state, elapsed);
  entry.chip.hidden = !chip.visible;
  entry.chip.dataset.state = chip.kind;
  entry.chip.title = chip.title;
  entry.text.textContent = chip.text;
  // The home page's headline pill follows the API.
  if (service.id === "api") {
    const pill = document.getElementById("apiStatus");
    const label = document.getElementById("apiStatusText");
    if (pill !== null)
      pill.dataset.state = view.kind === "online" ? "up" : view.kind === "down" ? "down" : "waking";
    if (label !== null)
      label.textContent =
        view.kind === "online"
          ? "Live"
          : view.kind === "down"
            ? "The free server is not answering right now. Try again in a minute"
            : "Waking the free server, this can take about a minute";
  }
}

const ticker = setInterval(() => {
  let pending = false;
  for (const service of SERVICES) {
    if (status[service.id] === "pending") {
      pending = true;
      paint(service);
    }
  }
  if (!pending) clearInterval(ticker);
}, 1000);

for (const service of SERVICES) {
  paint(service);
  void probe(service.origin, {
    fetchFn: (url, init) => fetch(url, init),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }).then((result) => {
    status[service.id] = result.state;
    paint(service);
    window.dispatchEvent(
      new CustomEvent("gk:status", { detail: { id: service.id, state: result.state } }),
    );
  });
}
