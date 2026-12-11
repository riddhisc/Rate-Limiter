import { readFile } from "node:fs/promises";
import { validateRule, type Rule } from "@riddhisc/gatekeeper-core";
import { UsageError } from "./io.js";

export interface LoadedRule {
  readonly project: string;
  readonly rule: Rule;
}

export interface RulesReport {
  readonly rules: readonly LoadedRule[];
  /** Problems that stop the file from loading in the API. */
  readonly errors: readonly string[];
  /** Things that load fine but are probably not what you meant. */
  readonly warnings: readonly string[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const PROJECT_KEYS = new Set([
  "id",
  "name",
  "version",
  "failMode",
  "trustedProxyDepth",
  "allowlist",
  "denylist",
  "rules",
]);

export async function readJsonFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    const why = e instanceof Error ? e.message : "unknown error";
    throw new UsageError(`cannot read ${path}: ${why}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    const why = e instanceof Error ? e.message : "invalid JSON";
    throw new UsageError(`${path} is not valid JSON: ${why}`);
  }
}

/**
 * Accepts the same document the API loads (`{ "projects": [...] }`) and, to make quick experiments
 * easy, a bare `{ "rules": [...] }`, an array of rules, or a single rule.
 */
export function checkRulesDocument(doc: unknown): RulesReport {
  const rules: LoadedRule[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const groups: { label: string; ruleDocs: unknown[]; where: string }[] = [];
  if (isObj(doc) && Array.isArray(doc.projects)) {
    const projects = doc.projects as unknown[];
    if (projects.length === 0) errors.push("projects: at least one project is required");
    projects.forEach((p, i) => {
      const at = `projects[${String(i)}]`;
      if (!isObj(p)) {
        errors.push(`${at}: must be an object`);
        return;
      }
      for (const k of Object.keys(p))
        if (!PROJECT_KEYS.has(k)) errors.push(`${at}.${k}: unknown field`);
      if (typeof p.id !== "string" || !ID.test(p.id))
        errors.push(`${at}.id: must match [A-Za-z0-9_-]{1,64}`);
      if (typeof p.name !== "string") errors.push(`${at}.name: must be a string`);
      if (typeof p.version !== "number" || !Number.isInteger(p.version) || p.version < 1)
        errors.push(`${at}.version: must be a positive integer`);
      if (p.failMode !== undefined && p.failMode !== "open" && p.failMode !== "closed")
        errors.push(`${at}.failMode: must be "open" or "closed"`);
      if (!Array.isArray(p.rules)) {
        errors.push(`${at}.rules: must be an array`);
        return;
      }
      groups.push({
        label: typeof p.id === "string" ? p.id : at,
        ruleDocs: p.rules as unknown[],
        where: `${at}.rules`,
      });
    });
  } else if (isObj(doc) && Array.isArray(doc.rules)) {
    groups.push({ label: "default", ruleDocs: doc.rules as unknown[], where: "rules" });
  } else if (Array.isArray(doc)) {
    groups.push({ label: "default", ruleDocs: doc as unknown[], where: "" });
  } else if (isObj(doc) && "routes" in doc) {
    groups.push({ label: "default", ruleDocs: [doc], where: "" });
  } else {
    errors.push('expected { "projects": [...] }, { "rules": [...] }, a list of rules or one rule');
  }

  for (const g of groups) {
    const seen = new Set<string>();
    if (g.ruleDocs.length === 0)
      warnings.push(`project ${g.label}: has no rules, nothing is limited`);
    g.ruleDocs.forEach((doc, i) => {
      const at = `${g.where}[${String(i)}]`;
      const result = validateRule(doc);
      if (!result.ok) {
        for (const issue of result.errors)
          errors.push(`${at}${issue.path === "" ? "" : `.${issue.path}`}: ${issue.message}`);
        return;
      }
      const rule = result.value;
      if (seen.has(rule.id)) errors.push(`${at}.id: duplicate rule id "${rule.id}" in ${g.label}`);
      seen.add(rule.id);
      rules.push({ project: g.label, rule });
      if (rule.mode === "dry_run")
        warnings.push(`rule ${rule.id} (${g.label}): dry_run mode, it reports but never blocks`);
    });
  }

  return { rules, errors, warnings };
}
