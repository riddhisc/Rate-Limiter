import type { Rule } from "./types.js";

const clean = (route: string): string[] => {
  const path = route.split("?")[0] ?? "";
  return path.split("/").filter((s) => s.length > 0);
};

interface Specificity {
  literals: number;
  params: number;
  wildcard: boolean;
}

function matchPattern(pattern: string, route: string): Specificity | null {
  const p = clean(pattern);
  const r = clean(route);
  const s: Specificity = { literals: 0, params: 0, wildcard: false };
  for (let i = 0; i < p.length; i++) {
    const seg = p[i] as string;
    if (seg === "*" && i === p.length - 1) {
      s.wildcard = true;
      return r.length >= i ? s : null;
    }
    const actual = r[i];
    if (actual === undefined) return null;
    if (seg.startsWith(":")) s.params += 1;
    else if (seg === actual) s.literals += 1;
    else return null;
  }
  return p.length === r.length ? s : null;
}

const better = (a: Specificity, b: Specificity): boolean => {
  if (a.wildcard !== b.wildcard) return !a.wildcard;
  if (a.literals !== b.literals) return a.literals > b.literals;
  return a.params < b.params;
};

/** Most specific rule wins (literal > :param > trailing *); ties go to the earlier rule. */
export function selectRule(
  rules: readonly Rule[],
  route: string,
  method: string,
): Rule | undefined {
  let best: { rule: Rule; spec: Specificity } | undefined;
  for (const rule of rules) {
    if (rule.methods !== undefined && !rule.methods.includes(method.toUpperCase())) continue;
    for (const pattern of rule.routes) {
      const spec = matchPattern(pattern, route);
      if (spec !== null && (best === undefined || better(spec, best.spec))) best = { rule, spec };
    }
  }
  return best?.rule;
}
