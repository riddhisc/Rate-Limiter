import { createHmac } from "node:crypto";
import type { RollupRow } from "./rollup.js";
import { assertPublicUrl } from "./ssrf.js";

export interface AlertRule {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  /** Fires when denied+challenged requests in the window reach this count... */
  readonly minBlocked: number;
  /** ...and (optionally) make up at least this fraction of all requests. */
  readonly minBlockedRatio?: number;
  readonly windowMinutes: number;
  /** Do not re-fire for this long after firing. */
  readonly cooldownMs: number;
  readonly channels: readonly AlertChannel[];
}

export type AlertChannel =
  | { readonly type: "slack"; readonly url: string }
  | { readonly type: "webhook"; readonly url: string; readonly secret: string }
  | { readonly type: "email"; readonly to: string };

export interface AlertEvent {
  readonly ruleId: string;
  readonly projectId: string;
  readonly name: string;
  readonly blocked: number;
  readonly total: number;
  readonly windowMinutes: number;
  readonly firedAt: number;
}

export function evaluate(
  rule: AlertRule,
  rows: readonly RollupRow[],
  nowMs: number,
): AlertEvent | null {
  const from = nowMs - rule.windowMinutes * 60_000;
  let blocked = 0;
  let total = 0;
  for (const r of rows) {
    if (r.projectId !== rule.projectId || r.bucket < from - 59_999 || r.bucket > nowMs) continue;
    total += r.count;
    if (r.decision !== "allow") blocked += r.count;
  }
  if (blocked < rule.minBlocked) return null;
  if (rule.minBlockedRatio !== undefined && (total === 0 || blocked / total < rule.minBlockedRatio))
    return null;
  return {
    ruleId: rule.id,
    projectId: rule.projectId,
    name: rule.name,
    blocked,
    total,
    windowMinutes: rule.windowMinutes,
    firedAt: nowMs,
  };
}

export interface Notifier {
  send(channel: AlertChannel, event: AlertEvent): Promise<void>;
}

/** `t=<unix>,v1=<hex hmac of "t.body">`: receivers reject old timestamps to stop replays. */
export function signWebhook(secret: string, body: string, unixSeconds: number): string {
  return `t=${String(unixSeconds)},v1=${createHmac("sha256", secret)
    .update(`${String(unixSeconds)}.${body}`)
    .digest("hex")}`;
}

export function verifyWebhook(
  secret: string,
  body: string,
  header: string,
  nowSeconds: number,
  toleranceSeconds = 300,
): boolean {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (m === null) return false;
  const t = Number(m[1]);
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return false;
  const expected = signWebhook(secret, body, t);
  return expected.length === header.length && expected === header;
}

export const describeAlert = (e: AlertEvent): string =>
  `Gatekeeper alert "${e.name}": ${String(e.blocked)} of ${String(e.total)} requests blocked in the last ${String(e.windowMinutes)} min (project ${e.projectId}).`;

export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

export class HttpNotifier implements Notifier {
  constructor(
    private readonly options: {
      fetch?: typeof fetch;
      mailer?: Mailer;
      clock?: () => number;
      timeoutMs?: number;
      /** Decides whether a tenant-supplied URL is safe to call. Defaults to the public-address check. */
      urlGuard?: (url: string) => Promise<unknown>;
    } = {},
  ) {}

  async send(channel: AlertChannel, event: AlertEvent): Promise<void> {
    const f = this.options.fetch ?? fetch;
    const signal = AbortSignal.timeout(this.options.timeoutMs ?? 5000);
    if (channel.type === "email") {
      if (this.options.mailer === undefined) throw new Error("no mailer configured");
      await this.options.mailer.send(
        channel.to,
        `[Gatekeeper] ${event.name}`,
        describeAlert(event),
      );
      return;
    }
    const body = JSON.stringify(
      channel.type === "slack"
        ? { text: describeAlert(event) }
        : { type: "alert.fired", data: event },
    );
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (channel.type === "webhook")
      headers["gatekeeper-signature"] = signWebhook(
        channel.secret,
        body,
        Math.floor((this.options.clock ?? Date.now)() / 1000),
      );
    await (this.options.urlGuard ?? ((u: string) => assertPublicUrl(u)))(channel.url);
    // A redirect could bounce a public URL to an internal one, so refuse them all.
    const res = await f(channel.url, { method: "POST", headers, body, signal, redirect: "error" });
    if (!res.ok) throw new Error(`${channel.type} responded ${String(res.status)}`);
  }
}

export interface FiredStore {
  lastFired(ruleId: string): Promise<number | undefined>;
  markFired(ruleId: string, at: number): Promise<void>;
}

export class MemoryFiredStore implements FiredStore {
  private readonly map = new Map<string, number>();
  lastFired(id: string): Promise<number | undefined> {
    return Promise.resolve(this.map.get(id));
  }
  markFired(id: string, at: number): Promise<void> {
    this.map.set(id, at);
    return Promise.resolve();
  }
}

export interface AlertRunResult {
  readonly fired: readonly AlertEvent[];
  readonly failures: readonly { ruleId: string; channel: string; error: string }[];
}

/**
 * One failing channel must not stop the others, and a rule is only marked fired if at least one
 * channel succeeded, so a total outage retries on the next tick instead of silently losing the alert.
 */
export async function runAlerts(
  rules: readonly AlertRule[],
  rows: readonly RollupRow[],
  deps: { notifier: Notifier; fired: FiredStore; nowMs: number },
): Promise<AlertRunResult> {
  const fired: AlertEvent[] = [];
  const failures: { ruleId: string; channel: string; error: string }[] = [];
  for (const rule of rules) {
    const last = await deps.fired.lastFired(rule.id);
    if (last !== undefined && deps.nowMs - last < rule.cooldownMs) continue;
    const event = evaluate(rule, rows, deps.nowMs);
    if (event === null) continue;
    let delivered = 0;
    for (const channel of rule.channels) {
      try {
        await deps.notifier.send(channel, event);
        delivered += 1;
      } catch (error) {
        failures.push({
          ruleId: rule.id,
          channel: channel.type,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (delivered > 0) {
      await deps.fired.markFired(rule.id, deps.nowMs);
      fired.push(event);
    }
  }
  return { fired, failures };
}
