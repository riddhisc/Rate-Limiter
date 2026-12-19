import { CHANNELS, snapshotKey, versionKey, type ProjectConfig } from "./config.js";
import { revokeKeyProjection, writeKeyProjection, type KeyProjection } from "./key-projection.js";
import type { RedisClient } from "./redis-client.js";

/** How the control plane pushes state to the data plane. */
export interface DataPlanePublisher {
  publishSnapshot(config: ProjectConfig): Promise<void>;
  setKeyProjection(hash: string, projection: KeyProjection): Promise<void>;
  revokeKey(hash: string): Promise<void>;
  /** Deletes the stored configuration of a project that no longer exists (guest clean-up). */
  purgeProject?(projectId: string): Promise<void>;
}

export class RedisDataPlanePublisher implements DataPlanePublisher {
  constructor(private readonly redis: RedisClient) {}

  /** Order matters: snapshot first, then the version pointer, then the notification. */
  async publishSnapshot(config: ProjectConfig): Promise<void> {
    await this.redis.set(snapshotKey(config.id), JSON.stringify(config));
    await this.redis.set(versionKey(config.id), String(config.version));
    await this.redis.publish(
      CHANNELS.config,
      JSON.stringify({ projectId: config.id, version: config.version }),
    );
  }

  async setKeyProjection(hash: string, projection: KeyProjection): Promise<void> {
    await writeKeyProjection(this.redis, hash, projection);
  }

  async purgeProject(projectId: string): Promise<void> {
    await this.redis.del(snapshotKey(projectId));
    await this.redis.del(versionKey(projectId));
  }

  async revokeKey(hash: string): Promise<void> {
    await revokeKeyProjection(this.redis, hash);
    await this.redis.publish(CHANNELS.keys, JSON.stringify({ hash }));
  }
}
