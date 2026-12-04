import { CHANNELS, snapshotKey, versionKey, type ProjectConfig } from "./config.js";
import type { RedisClient } from "./redis-client.js";

export interface LiveConfigOptions {
  readonly redis: RedisClient;
  /** Safety-net poll, because pub/sub drops messages. Staleness is bounded by this. Default 2000ms. */
  readonly pollMs?: number;
  /** Used until a project has a snapshot in Redis (local dev with a rules file). */
  readonly bootstrap?: { get(projectId: string): ProjectConfig | undefined };
  readonly onUpdate?: (config: ProjectConfig) => void;
  readonly onError?: (error: unknown) => void;
}

interface Entry {
  readonly config: ProjectConfig | undefined;
  readonly checkedAt: number;
}

/**
 * The data plane's view of project configuration: an in-memory cache kept fresh by
 * (1) pub/sub invalidations for ~immediate propagation and (2) a version poll as the safety net.
 * Versions only move forward, so reordered or duplicated messages are harmless.
 */
export class LiveConfig {
  private readonly cache = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => void) | undefined;
  private readonly pollMs: number;

  constructor(private readonly options: LiveConfigOptions) {
    this.pollMs = options.pollMs ?? 2000;
  }

  async start(): Promise<void> {
    this.unsubscribe = await this.options.redis.subscribe(CHANNELS.config, (message) => {
      try {
        const { projectId, version } = JSON.parse(message) as {
          projectId?: unknown;
          version?: unknown;
        };
        if (typeof projectId === "string" && typeof version === "number")
          void this.refresh(projectId, version);
      } catch (error) {
        this.options.onError?.(error);
      }
    });
    this.timer = setInterval(() => {
      void this.poll();
    }, this.pollMs);
  }

  stop(): void {
    this.unsubscribe?.();
    if (this.timer !== undefined) clearInterval(this.timer);
  }

  get size(): number {
    return [...this.cache.values()].filter((e) => e.config !== undefined).length;
  }

  async get(projectId: string): Promise<ProjectConfig | undefined> {
    const hit = this.cache.get(projectId);
    if (hit?.config !== undefined) return hit.config;
    if (hit !== undefined && Date.now() - hit.checkedAt < 1000)
      return this.options.bootstrap?.get(projectId); // brief negative cache
    await this.refresh(projectId, 0);
    return this.cache.get(projectId)?.config ?? this.options.bootstrap?.get(projectId);
  }

  private async poll(): Promise<void> {
    for (const [projectId, entry] of this.cache) {
      if (entry.config === undefined) continue;
      try {
        const raw = await this.options.redis.get(versionKey(projectId));
        const latest = raw === null ? 0 : Number(raw);
        if (latest > entry.config.version) await this.refresh(projectId, latest);
      } catch (error) {
        this.options.onError?.(error); // Redis blip: keep serving the last known config
      }
    }
  }

  private refresh(projectId: string, atLeast: number): Promise<void> {
    const current = this.cache.get(projectId)?.config;
    if (current !== undefined && atLeast !== 0 && current.version >= atLeast)
      return Promise.resolve();
    const running = this.inflight.get(projectId);
    if (running !== undefined) return running;
    const job = this.load(projectId).finally(() => {
      this.inflight.delete(projectId);
    });
    this.inflight.set(projectId, job);
    return job;
  }

  private async load(projectId: string): Promise<void> {
    try {
      const raw = await this.options.redis.get(snapshotKey(projectId));
      const prev = this.cache.get(projectId)?.config;
      if (raw === null) {
        if (prev === undefined)
          this.cache.set(projectId, { config: undefined, checkedAt: Date.now() });
        return;
      }
      const config = JSON.parse(raw) as ProjectConfig;
      if (prev !== undefined && config.version <= prev.version) return; // never go backwards
      this.cache.set(projectId, { config, checkedAt: Date.now() });
      this.options.onUpdate?.(config);
    } catch (error) {
      this.options.onError?.(error);
    }
  }
}
