import { seenKey, type RedisClient } from "@riddhisc/gatekeeper-core";

/** Records "this project's key works" once per process, off the hot path, for the onboarding wizard. */
export class FirstCheckTracker {
  private readonly seen = new Set<string>();
  constructor(
    private readonly redis: RedisClient,
    private readonly clock: () => number = Date.now,
  ) {}

  note(projectId: string): void {
    if (this.seen.has(projectId)) return;
    this.seen.add(projectId);
    this.redis.set(seenKey(projectId), String(this.clock())).catch(() => {
      this.seen.delete(projectId); // retry on the next request
    });
  }
}

export async function readFirstCheck(
  redis: RedisClient,
  projectId: string,
): Promise<number | null> {
  const v = await redis.get(seenKey(projectId));
  return v === null ? null : Number(v);
}
