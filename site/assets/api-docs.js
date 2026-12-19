import {
  API_ORIGIN,
  buildTryRequest,
  checkBodyFor,
  isDocument,
  operations,
  plainText,
  schemaRows,
} from "./api-docs-core.js";
import snapshot from "./openapi-snapshot.js";

// DOM only through createElement/textContent: nothing from the OpenAPI document is ever parsed as HTML.
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function visitor() {
  const fresh = "docs-" + Math.random().toString(36).slice(2, 10);
  try {
    const saved = sessionStorage.getItem("gk-visitor");
    if (saved) return saved;
    sessionStorage.setItem("gk-visitor", fresh);
  } catch {
    /* storage blocked: a new id per page load is fine */
  }
  return fresh;
}
const who = visitor();

const list = document.getElementById("endpoints");
const schemasEl = document.getElementById("schemas");
const source = document.getElementById("docsSource");
const intro = document.getElementById("docsIntro");
let rendered = "";

function table(headers, rows) {
  const t = el("table", "api-table");
  const head = el("tr");
  for (const h of headers) head.append(el("th", "", h));
  t.append(head);
  for (const r of rows) {
    const tr = el("tr");
    for (const c of r) tr.append(el("td", "", c));
    t.append(tr);
  }
  return t;
}

function tryPanel(op) {
  const box = el("div", "api-try");
  box.append(el("h4", "", "Try it on the live API"));
  box.append(
    el(
      "p",
      "api-note",
      op.secured
        ? "Sends the public demo key that is already on the live demo page. It can only reach the demo project."
        : "No key needed.",
    ),
  );
  const query = {};
  for (const p of op.parameters.filter((x) => x.in === "query")) {
    const label = el("label", "api-field", p.name + " ");
    const input = document.createElement("input");
    input.type = "number";
    input.className = "api-input";
    if (p.minimum !== undefined) input.min = String(p.minimum);
    if (p.maximum !== undefined) input.max = String(p.maximum);
    input.placeholder = p.default !== undefined ? String(p.default) : "";
    input.addEventListener("input", () => {
      query[p.name] = input.value;
    });
    label.append(input);
    box.append(label);
  }
  let area = null;
  if (op.body) {
    area = document.createElement("textarea");
    area.className = "api-body";
    area.rows = 7;
    area.spellcheck = false;
    area.setAttribute("aria-label", "Request body (JSON)");
    area.value =
      op.id === "post /v1/check" ? checkBodyFor(who) : JSON.stringify(op.body.example, null, 2);
    box.append(area);
  }
  const run = el("button", "btn primary", "Send request");
  run.type = "button";
  const out = el("pre", "api-out");
  out.hidden = true;
  run.addEventListener("click", async () => {
    out.hidden = false;
    let req;
    try {
      req = buildTryRequest(op, area ? area.value : "", query);
    } catch (e) {
      out.textContent =
        e instanceof SyntaxError ? "The body is not valid JSON." : String(e.message);
      return;
    }
    run.disabled = true;
    out.textContent = "Sending... the free server can take about a minute to wake up.";
    try {
      const res = await fetch(req.url, req.init);
      const text = await res.text();
      let shown = text;
      try {
        shown = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* not JSON: show as is */
      }
      const lines = ["HTTP " + res.status];
      const retry = res.headers.get("retry-after");
      if (retry) lines.push("retry-after: " + retry);
      out.textContent = lines.join("\n") + "\n\n" + shown.slice(0, 6000);
    } catch {
      out.textContent =
        "Could not reach the API. It may be waking up (the free tier sleeps); try again in a minute.";
    } finally {
      run.disabled = false;
    }
  });
  box.append(run, out);
  return box;
}

function operationCard(op) {
  const d = el("details", "api-op");
  const s = el("summary");
  s.append(el("span", "api-method m-" + op.method, op.method.toUpperCase()));
  s.append(el("code", "api-path", op.path));
  s.append(el("span", "api-sum", op.summary));
  if (op.secured) s.append(el("span", "api-lock", "key required"));
  d.append(s);
  const inner = el("div", "api-op-body");
  if (op.description) {
    for (const para of op.description.split("\n\n")) inner.append(el("p", "", plainText(para)));
  }
  if (op.parameters.length) {
    inner.append(el("h4", "", "Parameters"));
    inner.append(
      table(
        ["Name", "In", "Type", "Notes"],
        op.parameters.map((p) => [
          p.name + (p.required ? " (required)" : ""),
          p.in,
          p.type,
          [
            p.minimum !== undefined ? "min " + p.minimum : "",
            p.maximum !== undefined ? "max " + p.maximum : "",
            p.default !== undefined ? "default " + p.default : "",
            plainText(p.description),
          ]
            .filter(Boolean)
            .join(", "),
        ]),
      ),
    );
  }
  if (op.body) {
    inner.append(el("h4", "", "Example request body"));
    inner.append(el("pre", "api-code", JSON.stringify(op.body.example, null, 2)));
  }
  inner.append(el("h4", "", "Responses"));
  inner.append(
    table(
      ["Status", "Meaning"],
      op.responses.map((r) => [r.code, plainText(r.description)]),
    ),
  );
  if (op.tryable) inner.append(tryPanel(op));
  d.append(inner);
  return d;
}

function render(doc, label) {
  const key = JSON.stringify(doc);
  source.textContent = label;
  if (key === rendered) return;
  rendered = key;
  intro.textContent = plainText(doc.info.description.split("\n\n")[0]).replace(
    /Back to the Gatekeeper site/,
    "",
  );
  list.replaceChildren(...operations(doc).map(operationCard));
  schemasEl.replaceChildren(
    ...schemaRows(doc).map((sch) => {
      const box = el("div", "api-schema");
      box.append(el("h3", "", sch.name));
      if (sch.rows.length) {
        box.append(
          table(
            ["Field", "Type", "Notes"],
            sch.rows.map((r) => [
              r.field + (r.required ? " (required)" : ""),
              r.type,
              plainText(r.description),
            ]),
          ),
        );
      }
      return box;
    }),
  );
}

async function main() {
  // 1) The snapshot built with the site: instant, works while the API sleeps.
  if (isDocument(snapshot)) {
    render(snapshot, "Showing the snapshot built with this site. Checking the live API...");
  } else {
    source.textContent = "Could not load the bundled snapshot.";
  }
  // 2) The live document, in the background. If it answers, it replaces the snapshot.
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 90000);
    const res = await fetch(API_ORIGIN + "/openapi.json", { signal: ctl.signal });
    clearTimeout(t);
    const live = await res.json();
    if (isDocument(live)) render(live, "Live: this is the document the running API serves.");
  } catch {
    if (rendered) {
      source.textContent =
        "Showing the snapshot built with this site. The live API is asleep or unreachable, so Try it may take a minute.";
    }
  }
}
main();
