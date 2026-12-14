/** Thrown when too many callers are already waiting for a key, or too many keys are in use. */
export class GateFullError extends Error {
  constructor(
    /** How many callers were waiting behind the running one when this one was refused. */
    readonly waiting: number,
  ) {
    super("too many callers are waiting");
    this.name = "GateFullError";
  }
}

interface Lane {
  running: boolean;
  readonly queue: (() => void)[];
}

/**
 * Lets one piece of work per key run at a time. Callers for the same key wait in first-in,
 * first-out order, and at most `maxQueue` may wait; the next one is refused with
 * {@link GateFullError}. Different keys never wait for each other.
 *
 * A key's entry exists only while work for it is running or waiting, so idle keys cost nothing,
 * and at most `maxKeys` keys are tracked at once (a further new key is refused the same way).
 * In memory, one process only, like the attempt limiters.
 */
export class SerialGate {
  private readonly lanes = new Map<string, Lane>();

  constructor(
    private readonly maxQueue = 5,
    private readonly maxKeys = 10_000,
  ) {}

  /** Number of keys currently running or waiting. */
  get size(): number {
    return this.lanes.size;
  }

  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    let lane = this.lanes.get(key);
    if (lane === undefined) {
      if (this.lanes.size >= this.maxKeys) throw new GateFullError(0);
      lane = { running: false, queue: [] };
      this.lanes.set(key, lane);
    }
    if (lane.running) {
      if (lane.queue.length >= this.maxQueue) throw new GateFullError(lane.queue.length);
      const mine = lane;
      // The finishing caller hands the turn over directly, so `running` stays true.
      await new Promise<void>((resolve) => {
        mine.queue.push(resolve);
      });
    } else {
      lane.running = true;
    }
    try {
      return await work();
    } finally {
      const next = lane.queue.shift();
      if (next === undefined) this.lanes.delete(key);
      else next();
    }
  }
}
