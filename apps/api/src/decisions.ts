import { createHmac } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { z } from "zod";
import type { KeyAuthenticator } from "./auth.js";
import { problem, type HttpResult } from "./handlers.js";
import type { Metrics } from "./metrics.js";

/**
 * GET /v1/decisions/recent: a read-only window onto the decision event stream, built so the public
 * demo can feed the website's replay tool with real (masked) traffic.
 *
 * Safety properties, each covered by a test:
 *  - never writes anything (XREVRANGE only; no counters, penalties, quotas or stream writes);
 *  - reads at most MAX_SCAN entries, once per CACHE_MS, with a hard timeout;
 *  - serves only one public project, and only to a key holding the `decisions:read` scope;
 *  - never returns a raw client identifier: IPs are truncated, everything else is keyed-hashed.
 */

export const READ_SCOPE = "decisions:read";
export const MAX_SCAN = 500;
const DEFAULT_LIMIT = 200;
const CACHE_MS = 2000;
const READ_TIMEOUT_MS = 300;
const MAX_TEXT = 128;

/** Domain-separation label: the masking key is derived from the pepper, never the pepper itself. */
const MASK_KEY_LABEL = "gatekeeper/decisions-mask/v1";

export function deriveMaskKey(pepper: string): Buffer {
  return createHmac("sha256", pepper).update(MASK_KEY_LABEL).digest();
}

/** IPv4 -> /24, IPv6 -> /48, anything else -> `type:` plus 8 hex chars of a keyed hash. */
export function maskSubject(type: string, value: string, maskKey: Buffer): string {
  if (type === "ip") {
    const v4 = ipv4Of(value);
    if (v4 !== null) return `${v4.split(".").slice(0, 3).join(".")}.0/24`;
    if (isIPv6(value)) return `${expandIpv6(value).slice(0, 3).join(":")}::/48`;
  }
  const digest = createHmac("sha256", maskKey)
    .update(`${type}\u0000${value}`)
    .digest("hex")
    .slice(0, 8);
  return `${type.slice(0, 16)}:${digest}`;
}

function ipv4Of(value: string): string | null {
  if (isIPv4(value)) return value;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  const inner = mapped?.[1];
  return inner !== undefined && isIPv4(inner) ? inner : null;
}

function expandIpv6(value: string): string[] {
  const [head = "", tail] = value.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(Math.max(fill, 0)).fill("0"), ...right].map((h) =>
    h.toLowerCase().padStart(4, "0"),
  );
}

export interface ClientIpOptions {
  /** A header the platform sets and the client cannot (for example true-client-ip behind Cloudflare). */
  readonly header?: string;
  /** Trusted proxies in front of the app: the client is this many entries from the RIGHT of X-Forwarded-For. */
  readonly proxyDepth: number;
}

type Headers = Readonly<Record<string, string | string[] | undefined>>;

const first = (v: string | string[] | undefined): string | undefined =>
  Array.isArray(v) ? v.join(",") : v;

function cleanIp(raw: string): string | null {
  const v = raw.trim();
  return isIPv4(v) || isIPv6(v) ? v : null;
}

/**
 * Same rule as the SDK: X-Forwarded-For is only trusted from the right, because each trusted proxy
 * appends the address it saw and anything further left is client-controlled.
 */
export function resolveClientIp(
  headers: Headers,
  remoteAddress: string | undefined,
  options: ClientIpOptions,
): string {
  if (options.header !== undefined) {
    const raw = first(headers[options.header.toLowerCase()]);
    const ip = raw === undefined ? null : cleanIp(raw.split(",")[0] ?? "");
    if (ip !== null) return ip;
  }
  if (options.proxyDepth > 0) {
    const xff = first(headers["x-forwarded-for"]);
    if (xff !== undefined) {
      const entries = xff
        .split(",")
        .map((e) => e.trim())
        .filter((e) => e !== "");
      const picked = entries[entries.length - options.proxyDepth];
      const ip = picked === undefined ? null : cleanIp(picked);
      if (ip !== null) return ip;
    }
  }
  return (remoteAddress !== undefined ? cleanIp(remoteAddress) : null) ?? "unknown";
}

/** In-process fixed-window limiter. Deliberately not Gatekeeper's own limiter: it must write nothing to Redis. */
export class LocalRateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly clock: () => number,
    private readonly maxKeys = 5000,
  ) {}

  /** Returns 0 when allowed, otherwise the milliseconds until the window resets. */
  take(key: string): number {
    const now = this.clock();
    let bucket = this.buckets.get(key);
    if (bucket === undefined || now - bucket.windowStart >= this.windowMs) {
      bucket = { windowStart: now, count: 0 };
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
      if (this.buckets.size > this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
    }
    if (bucket.count >= this.limit) return Math.max(this.windowMs - (now - bucket.windowStart), 1);
    bucket.count += 1;
    return 0;
  }
}

/** The one Redis command this feature needs. Satisfied by ioredis `call` and by the test RespClient. */
export interface RawRedis {
  command(...args: readonly (string | number)[]): Promise<unknown>;
}

export interface DecisionRow {
  readonly ts: number;
  readonly time: string;
  readonly client: string;
  readonly route: string;
  readonly method: string;
  readonly decision: string;
  readonly reason: string;
  readonly ruleId: string;
}

export interface DecisionsOptions {
  readonly redis: RawRedis;
  readonly auth: KeyAuthenticator;
  readonly metrics: Metrics;
  readonly pepper: string;
  readonly publicProject: string;
  readonly client: ClientIpOptions;
  readonly stream?: string;
  readonly clock?: () => number;
  readonly perClientPerMinute?: number;
  readonly globalPerMinute?: number;
}

const QuerySchema = z
  .object({ limit: z.coerce.number().int().min(1).max(MAX_SCAN).default(DEFAULT_LIMIT) })
  .strict();

export class DecisionsService {
  private readonly stream: string;
  private readonly clock: () => number;
  private readonly maskKey: Buffer;
  private readonly perClient: LocalRateLimiter;
  private readonly global: LocalRateLimiter;
  private cache: { at: number; rows: readonly DecisionRow[]; scanned: number } | null = null;
  private inflight: Promise<{ rows: readonly DecisionRow[]; scanned: number }> | null = null;

  constructor(private readonly options: DecisionsOptions) {
    this.stream = options.stream ?? "gk:events";
    this.clock = options.clock ?? Date.now;
    this.maskKey = deriveMaskKey(options.pepper);
    this.perClient = new LocalRateLimiter(options.perClientPerMinute ?? 10, 60_000, this.clock);
    this.global = new LocalRateLimiter(options.globalPerMinute ?? 120, 60_000, this.clock);
  }

  clientIp(headers: Headers, remoteAddress: string | undefined): string {
    return resolveClientIp(headers, remoteAddress, this.options.client);
  }

  async recent(input: {
    authorization: string | undefined;
    query: unknown;
    clientIp: string;
  }): Promise<HttpResult> {
    // Cheapest checks first, so abuse never reaches Redis.
    const wait = Math.max(this.perClient.take(input.clientIp), this.global.take("*"));
    if (wait > 0) {
      const res = problem(
        429,
        "rate_limited",
        "Too many requests",
        "This endpoint is limited to protect the demo server.",
      );
      return { ...res, headers: { ...res.headers, "Retry-After": String(Math.ceil(wait / 1000)) } };
    }

    const auth = await this.options.auth.authenticate(input.authorization);
    if (!auth.ok) {
      this.options.metrics.authFailures.inc({ reason: auth.reason });
      return problem(
        401,
        auth.reason === "revoked" ? "api_key_revoked" : "invalid_api_key",
        "Invalid or missing API key",
      );
    }
    if (!auth.projection.scopes.includes(READ_SCOPE)) {
      return problem(403, "insufficient_scope", `Key lacks the ${READ_SCOPE} scope`);
    }
    if (auth.projection.projectId !== this.options.publicProject) {
      return problem(403, "not_public", "Only the public demo project can be read here");
    }

    const parsed = QuerySchema.safeParse(input.query ?? {});
    if (!parsed.success)
      return problem(
        400,
        "invalid_request",
        "Invalid query",
        `limit must be an integer from 1 to ${String(MAX_SCAN)}`,
      );

    let snapshot: { rows: readonly DecisionRow[]; scanned: number };
    try {
      snapshot = await this.load();
    } catch {
      return problem(503, "events_unavailable", "Recent decisions are temporarily unavailable");
    }
    const rows = snapshot.rows.slice(0, parsed.data.limit);
    return {
      status: 200,
      headers: { "cache-control": "no-store" },
      body: {
        project: this.options.publicProject,
        order: "newest_first",
        clientsMasked: true,
        scanned: snapshot.scanned,
        count: rows.length,
        decisions: rows,
      },
    };
  }

  /** One shared read per CACHE_MS, however many visitors ask. Rows are masked once, here. */
  private load(): Promise<{ rows: readonly DecisionRow[]; scanned: number }> {
    const now = this.clock();
    if (this.cache !== null && now - this.cache.at < CACHE_MS) return Promise.resolve(this.cache);
    this.inflight ??= this.read()
      .then((fresh) => {
        this.cache = { at: this.clock(), ...fresh };
        return fresh;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async read(): Promise<{ rows: readonly DecisionRow[]; scanned: number }> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("timeout"));
      }, READ_TIMEOUT_MS);
    });
    try {
      const reply = await Promise.race([
        this.options.redis.command("XREVRANGE", this.stream, "+", "-", "COUNT", MAX_SCAN),
        timeout,
      ]);
      const entries = Array.isArray(reply) ? reply : [];
      const rows: DecisionRow[] = [];
      for (const entry of entries) {
        const fields = fieldsOf(entry);
        // The stream is shared by every tenant. Anything not from the public project is dropped here.
        if (fields === null || fields.projectId !== this.options.publicProject) continue;
        const ts = Number(fields.ts);
        if (!Number.isFinite(ts)) continue;
        rows.push({
          ts,
          time: new Date(ts).toISOString(),
          client: maskSubject(fields.subjectType ?? "", fields.subject ?? "", this.maskKey),
          route: tidy(fields.route ?? ""),
          method: tidy(fields.method ?? "")
            .toUpperCase()
            .slice(0, 16),
          decision: tidy(fields.decision ?? ""),
          reason: tidy(fields.reason ?? ""),
          ruleId: tidy(fields.ruleId ?? ""),
        });
      }
      return { rows, scanned: entries.length };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Callers choose their own route strings, so cut query strings and control characters and bound the length. */
function tidy(value: string): string {
  // eslint-disable-next-line no-control-regex
  return (value.split("?")[0] ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, MAX_TEXT);
}

function fieldsOf(entry: unknown): Record<string, string> | null {
  if (!Array.isArray(entry)) return null;
  const flat: unknown = entry[1];
  if (!Array.isArray(flat)) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) out[String(flat[i])] = String(flat[i + 1]);
  return out;
}
