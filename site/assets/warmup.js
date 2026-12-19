/* Wakes the two free Render services (API and dashboard) in the background and shows one status
   chip for each in the header. It never blocks the page, sets no cookies and stores nothing.
   Other scripts can read window.gkStatus or listen for the "gk:status" event. */
import { SERVICES, describe, probe } from "./warmup-core.js";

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
  const view = describe(service.name, state, Date.now() - entry.started);
  entry.chip.dataset.state = view.kind;
  entry.chip.title = view.text;
  entry.text.textContent = view.text;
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
