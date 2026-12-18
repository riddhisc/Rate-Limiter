// Pure helpers for the API reference page: no DOM, no network, so they can be unit tested.

export const API_ORIGIN = "https://gatekeeper-api-f0xw.onrender.com";

// Public keys that already ship in the live demo and the replay page. Each can only reach the demo
// project. The page never asks for, stores or sends any other key.
export const DEMO_KEY = "gk_test_demo0001_oQj7AM0Z9OIt6BgcnRE1uTUYWhmf2SCd";
export const READ_KEY = "gk_test_replay01_pN7LxAyOcCd3X74cjDdr5QEHUtgUr3A-";

/** Operations the page lets visitors run, and which public key (if any) each one sends. */
export const TRYABLE = {
  "post /v1/check": { key: DEMO_KEY },
  "post /v1/connection-test": { key: DEMO_KEY },
  "get /v1/decisions/recent": { key: READ_KEY },
  "get /healthz": { key: null },
  "get /readyz": { key: null },
};

const METHODS = ["get", "post", "put", "patch", "delete"];

export function isDocument(doc) {
  return (
    typeof doc === "object" &&
    doc !== null &&
    typeof doc.openapi === "string" &&
    typeof doc.paths === "object" &&
    doc.paths !== null &&
    typeof doc.info === "object" &&
    doc.info !== null
  );
}

/** Follows a local "#/components/..." reference. Returns undefined when it does not resolve. */
export function resolveRef(doc, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return undefined;
  let node = doc;
  for (const part of ref.slice(2).split("/")) {
    if (node === null || typeof node !== "object" || !(part in node)) return undefined;
    node = node[part];
  }
  return node;
}

function deref(doc, schema, depth = 0) {
  if (depth > 8 || schema === null || typeof schema !== "object") return schema;
  if (typeof schema.$ref === "string") return deref(doc, resolveRef(doc, schema.$ref), depth + 1);
  return schema;
}

/** A small example value for a schema: uses `example`, then `default`, then the first enum value. */
export function exampleFor(doc, schemaIn, depth = 0) {
  const schema = deref(doc, schemaIn, depth);
  if (schema === undefined || schema === null || typeof schema !== "object" || depth > 8) {
    return null;
  }
  if ("example" in schema) return schema.example;
  if ("default" in schema) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (schema.type === "object" || schema.properties) {
    const out = {};
    const props = schema.properties ?? {};
    const required = Array.isArray(schema.required) ? schema.required : Object.keys(props);
    for (const name of Object.keys(props)) {
      if (required.includes(name)) out[name] = exampleFor(doc, props[name], depth + 1);
    }
    return out;
  }
  if (schema.type === "array") return [exampleFor(doc, schema.items, depth + 1)];
  if (schema.type === "integer" || schema.type === "number") return schema.minimum ?? 0;
  if (schema.type === "boolean") return false;
  return "string";
}

/** "**bold**", "`code`" and "[text](url)" reduced to plain text, because the page uses textContent only. */
export function plainText(text) {
  return String(text ?? "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

/** Flat list of operations, in document order. */
export function operations(doc) {
  const out = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of METHODS) {
      const op = item?.[method];
      if (!op) continue;
      const media = op.requestBody?.content?.["application/json"];
      out.push({
        id: method + " " + path,
        method,
        path,
        summary: op.summary ?? "",
        description: op.description ?? "",
        secured: Array.isArray(op.security) && op.security.length > 0,
        parameters: (op.parameters ?? []).map((p) => ({
          name: p.name,
          in: p.in,
          required: p.required === true,
          type: p.schema?.type ?? "string",
          description: p.description ?? "",
          minimum: p.schema?.minimum,
          maximum: p.schema?.maximum,
          default: p.schema?.default,
        })),
        body: media
          ? { example: media.example ?? exampleFor(doc, media.schema), schema: media.schema }
          : null,
        responses: Object.entries(op.responses ?? {}).map(([code, r]) => ({
          code,
          description: deref(doc, r)?.description ?? "",
        })),
        tryable: TRYABLE[method + " " + path] !== undefined,
      });
    }
  }
  return out;
}

/** The schemas under components, as [name, description rows]. */
export function schemaRows(doc) {
  const out = [];
  for (const [name, schema] of Object.entries(doc.components?.schemas ?? {})) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    const rows = Object.entries(schema.properties ?? {}).map(([field, s]) => {
      const t = deref(doc, s);
      return {
        field,
        required: required.includes(field),
        type: Array.isArray(t?.enum) ? t.enum.join(" | ") : (t?.type ?? "object"),
        description: t?.description ?? "",
      };
    });
    out.push({ name, rows });
  }
  return out;
}

/**
 * Builds the request for a "Try it". Throws for an operation that is not on the allow list, a
 * path the document does not have, or a body that is not JSON, so nothing odd ever reaches fetch.
 */
export function buildTryRequest(op, bodyText, query = {}) {
  const rule = TRYABLE[op.id];
  if (rule === undefined) throw new Error("This operation cannot be tried from the website.");
  const url = new URL(API_ORIGIN + op.path);
  for (const p of op.parameters) {
    if (p.in === "query" && query[p.name] !== undefined && query[p.name] !== "") {
      url.searchParams.set(p.name, String(query[p.name]));
    }
  }
  const headers = { accept: "application/json" };
  if (rule.key !== null) headers.authorization = "Bearer " + rule.key;
  const init = { method: op.method.toUpperCase(), headers };
  if (op.body) {
    JSON.parse(bodyText); // throws SyntaxError on bad JSON
    headers["content-type"] = "application/json";
    init.body = bodyText;
  }
  return { url: url.toString(), init };
}

/** Example check body for a visitor, so nobody shares a counter with a stranger. */
export function checkBodyFor(visitorId) {
  return JSON.stringify(
    { subject: { type: "ip", value: visitorId }, route: "/api/login", method: "POST" },
    null,
    2,
  );
}
