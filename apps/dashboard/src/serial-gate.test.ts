import { describe, expect, it } from "vitest";
import { GateFullError, SerialGate } from "./serial-gate.js";

/** A promise the test settles by hand. */
function deferred() {
  let done!: () => void;
  const promise = new Promise<void>((resolve) => {
    done = resolve;
  });
  return { promise, done };
}
/** Resolves to the value, or to the error the promise rejected with. */
const outcome = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    (v) => v,
    (e: unknown) => e,
  );
function at<T>(list: readonly T[], i: number): T {
  const item = list[i];
  if (item === undefined) throw new Error("missing item");
  return item;
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("SerialGate", () => {
  it("runs one piece of work per key at a time, in arrival order", async () => {
    const gate = new SerialGate();
    const gates = [deferred(), deferred(), deferred()];
    const log: string[] = [];
    let running = 0;
    let peak = 0;
    const job = (i: number) =>
      gate.run("ada", async () => {
        running += 1;
        peak = Math.max(peak, running);
        log.push(`start ${String(i)}`);
        await at(gates, i).promise;
        log.push(`end ${String(i)}`);
        running -= 1;
        return i;
      });
    const all = [job(0), job(1), job(2)];
    await tick();
    expect(log).toEqual(["start 0"]);
    at(gates, 0).done();
    await tick();
    expect(log).toEqual(["start 0", "end 0", "start 1"]);
    at(gates, 1).done();
    at(gates, 2).done();
    expect(await Promise.all(all)).toEqual([0, 1, 2]);
    expect(peak).toBe(1);
  });

  it("does not make different keys wait for each other", async () => {
    const gate = new SerialGate();
    const hold = deferred();
    const first = gate.run("ada", () => hold.promise);
    expect(await gate.run("grace", () => Promise.resolve("done"))).toBe("done");
    hold.done();
    await first;
  });

  it("refuses a caller beyond the queue limit and still finishes the ones already waiting", async () => {
    const gate = new SerialGate(2);
    const hold = deferred();
    const results: Promise<string>[] = [];
    for (const name of ["a", "b", "c"])
      results.push(gate.run("ada", () => hold.promise.then(() => name)));
    await tick();
    // One running and two waiting: the fourth is refused straight away.
    const refused = await outcome(gate.run("ada", () => Promise.resolve("d")));
    expect(refused).toBeInstanceOf(GateFullError);
    expect((refused as GateFullError).waiting).toBe(2);
    hold.done();
    expect(await Promise.all(results)).toEqual(["a", "b", "c"]);
  });

  it("keeps working after a job throws", async () => {
    const gate = new SerialGate();
    const hold = deferred();
    const failing = gate.run("ada", async () => {
      await hold.promise;
      throw new Error("boom");
    });
    const next = gate.run("ada", () => Promise.resolve("ok"));
    hold.done();
    expect(((await outcome(failing)) as Error).message).toBe("boom");
    expect(await next).toBe("ok");
  });

  it("drops idle keys, so memory is bounded by the work in flight", async () => {
    const gate = new SerialGate();
    for (let i = 0; i < 500; i++)
      await gate.run(`user${String(i)}@example.com`, () => Promise.resolve());
    expect(gate.size).toBe(0);
  });

  it("tracks at most maxKeys keys at once", async () => {
    const gate = new SerialGate(5, 3);
    const hold = deferred();
    const live = ["a", "b", "c"].map((k) => gate.run(k, () => hold.promise));
    expect(gate.size).toBe(3);
    expect(await outcome(gate.run("d", () => Promise.resolve()))).toBeInstanceOf(GateFullError);
    expect(gate.size).toBe(3);
    // A key that is already tracked can still queue.
    const queued = gate.run("a", () => Promise.resolve("later"));
    hold.done();
    await Promise.all(live);
    expect(await queued).toBe("later");
    expect(gate.size).toBe(0);
    expect(await gate.run("d", () => Promise.resolve("fine"))).toBe("fine");
  });
});
