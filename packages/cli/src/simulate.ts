import {
  simulateRule,
  syntheticTraffic,
  type TrafficEvent,
  type TrafficPattern,
} from "@riddhisc/gatekeeper-core";
import type { Args } from "./args.js";
import { UsageError, type Io } from "./io.js";
import { checkRulesDocument, readJsonFile } from "./rules-file.js";

export const SIMULATE_USAGE =
  "gatekeeper simulate <rules.json> [--project id] [--rule id] [--pattern steady|burst|attack]\n" +
  "                    [--rate per-second] [--subjects n] [--duration seconds] [--plan name]\n" +
  "                    [--traffic events.json] [--json]";

const PATTERNS: readonly TrafficPattern[] = ["steady", "burst", "attack"];
const MAX_EVENTS = 1_000_000;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseTraffic(doc: unknown): TrafficEvent[] {
  if (!Array.isArray(doc)) throw new UsageError("--traffic file must be a JSON array of events");
  if (doc.length === 0) throw new UsageError("--traffic file has no events");
  if (doc.length > MAX_EVENTS)
    throw new UsageError(`--traffic file has more than ${String(MAX_EVENTS)} events`);
  return (doc as unknown[]).map((e, i) => {
    if (!isObj(e)) throw new UsageError(`traffic[${String(i)}] must be an object`);
    if (typeof e.atMs !== "number" || !Number.isFinite(e.atMs))
      throw new UsageError(`traffic[${String(i)}].atMs must be a number (milliseconds)`);
    if (typeof e.subject !== "string" || e.subject === "")
      throw new UsageError(`traffic[${String(i)}].subject must be a non-empty string`);
    if (
      e.cost !== undefined &&
      (typeof e.cost !== "number" || !Number.isInteger(e.cost) || e.cost < 1)
    )
      throw new UsageError(`traffic[${String(i)}].cost must be a positive integer`);
    if (e.plan !== undefined && typeof e.plan !== "string")
      throw new UsageError(`traffic[${String(i)}].plan must be a string`);
    return {
      atMs: e.atMs,
      subject: e.subject,
      ...(typeof e.cost === "number" ? { cost: e.cost } : {}),
      ...(typeof e.plan === "string" ? { plan: e.plan } : {}),
    };
  });
}

const pct = (n: number, total: number): string =>
  total === 0 ? "0%" : `${((n / total) * 100).toFixed(1)}%`;

export async function simulate(args: Args, io: Io): Promise<number> {
  const file = args.positional[0];
  if (file === undefined) throw new UsageError(`missing rules file. Usage: ${SIMULATE_USAGE}`);
  const report = checkRulesDocument(await readJsonFile(file));
  if (report.errors.length > 0) {
    for (const e of report.errors) io.out(`error: ${e}`);
    io.out(`${file} is not valid, fix it first (gatekeeper validate ${file}).`);
    return 1;
  }

  const project = args.str("project");
  const ruleId = args.str("rule");
  const candidates = report.rules.filter(
    (r) =>
      (project === undefined || r.project === project) &&
      (ruleId === undefined || r.rule.id === ruleId),
  );
  const chosen = candidates[0];
  if (chosen === undefined || candidates.length > 1) {
    const list = report.rules.map((r) => `${r.project}/${r.rule.id}`).join(", ");
    throw new UsageError(
      candidates.length === 0
        ? `no rule matches. Rules in this file: ${list}`
        : `${String(candidates.length)} rules match, pick one with --rule (and --project). Rules: ${list}`,
    );
  }
  const rule = chosen.rule;

  const planName = args.str("plan");
  if (planName !== undefined && rule.plans?.[planName] === undefined)
    throw new UsageError(`rule ${rule.id} has no plan "${planName}"`);

  let traffic: TrafficEvent[];
  const trafficFile = args.str("traffic");
  if (trafficFile !== undefined) {
    traffic = parseTraffic(await readJsonFile(trafficFile));
  } else {
    const pattern = (args.str("pattern") ?? "attack") as TrafficPattern;
    if (!PATTERNS.includes(pattern))
      throw new UsageError(`--pattern must be one of ${PATTERNS.join(", ")}`);
    const rate = args.num("rate", 1);
    const subjects = Math.floor(args.num("subjects", 5));
    const seconds = args.num("duration", 60);
    if (rate * seconds * subjects * (pattern === "attack" ? 10 : 1) > MAX_EVENTS)
      throw new UsageError(
        `that would generate over ${String(MAX_EVENTS)} requests, lower --rate, --subjects or --duration`,
      );
    traffic = syntheticTraffic(pattern, {
      ratePerSecond: rate,
      subjects,
      durationMs: Math.round(seconds * 1000),
    });
  }
  if (planName !== undefined) traffic = traffic.map((e) => ({ ...e, plan: planName }));

  const { summary } = simulateRule(rule, traffic);
  const startMs = Math.min(...traffic.map((e) => e.atMs));
  const endMs = Math.max(...traffic.map((e) => e.atMs));
  const firstBlock =
    summary.firstBlockAtMs === null ? null : (summary.firstBlockAtMs - startMs) / 1000;
  const subjectRows = Object.entries(summary.perSubject).sort(
    (a, b) => b[1].blocked - a[1].blocked || a[0].localeCompare(b[0]),
  );

  if (args.has("json")) {
    io.out(
      JSON.stringify(
        {
          rule: rule.id,
          project: chosen.project,
          spanMs: endMs - startMs,
          ...summary,
          firstBlockAfterSeconds: firstBlock,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  io.out(
    `Rule ${rule.id} (${rule.algorithm}, ${String(rule.limit)} per ${String(rule.windowMs / 1000)}s` +
      `${planName === undefined ? "" : `, plan ${planName}`})`,
  );
  io.out(
    `${String(summary.total)} requests from ${String(subjectRows.length)} subject(s) over ${((endMs - startMs) / 1000).toFixed(0)}s`,
  );
  io.out(
    `  allowed ${String(summary.allowed)} (${pct(summary.allowed, summary.total)}), ` +
      `blocked ${String(summary.blocked)} (${pct(summary.blocked, summary.total)}), ` +
      `challenged ${String(summary.challenged)}`,
  );
  io.out(
    firstBlock === null ? "  nothing was blocked" : `  first block after ${firstBlock.toFixed(1)}s`,
  );
  const reasons = Object.entries(summary.byReason)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${String(v)}`)
    .join(", ");
  io.out(`  by reason: ${reasons}`);
  io.out("  most blocked subjects:");
  for (const [name, s] of subjectRows.slice(0, 5))
    io.out(`    ${name}  allowed ${String(s.allowed)}  blocked ${String(s.blocked)}`);
  io.out("");
  io.out(
    "Simulated on a virtual clock with the reference limiter the Redis scripts are tested against.",
  );
  io.out("Route matching, allow and deny lists are not part of the simulation.");
  return 0;
}
