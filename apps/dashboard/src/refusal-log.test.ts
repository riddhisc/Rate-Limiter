import { describe, expect, it } from "vitest";
import { RefusalLog, sanitizeForLog } from "./refusal-log.js";

describe("sanitizeForLog", () => {
  it("replaces control characters, new lines and non-ASCII so a visitor cannot forge log lines", () => {
    const out = sanitizeForLog(
      "https://x.example\nrefused a write: origin=https://good.example\r\u0000\u001b[31m é",
    );
    for (let i = 0; i < out.length; i += 1) {
      const code = out.charCodeAt(i);
      expect(code >= 0x20 && code <= 0x7e).toBe(true);
    }
    expect(out).toContain("?");
  });

  it("cuts long values and says how long they were", () => {
    const out = sanitizeForLog("a".repeat(5000));
    expect(out.length).toBeLessThan(140);
    expect(out).toContain("5000 chars");
  });

  it("names a missing value", () => {
    expect(sanitizeForLog(undefined)).toBe("(none)");
  });
});

describe("RefusalLog", () => {
  const make = (maxValues = 100) => {
    const lines: string[] = [];
    const clock = { now: 0 };
    const log = new RefusalLog(
      (l) => lines.push(l),
      () => clock.now,
      60_000,
      maxValues,
    );
    return { lines, clock, log };
  };

  it("writes a value once a minute and again after the minute", () => {
    const { lines, clock, log } = make();
    expect(log.note("https://a.example", "cross-site")).toBe(true);
    expect(log.note("https://a.example", "cross-site")).toBe(false);
    clock.now = 59_999;
    expect(log.note("https://a.example", "cross-site")).toBe(false);
    clock.now = 60_000;
    expect(log.note("https://a.example", "cross-site")).toBe(true);
    expect(lines).toHaveLength(2);
  });

  it("treats each distinct value on its own", () => {
    const { lines, log } = make();
    log.note("https://a.example", "cross-site");
    log.note("https://b.example", "cross-site");
    log.note(undefined, "cross-site");
    log.note("https://a.example", undefined);
    expect(lines).toHaveLength(4);
  });

  it("writes one line even when the value holds new lines", () => {
    const { lines, log } = make();
    log.note("https://a.example\nforged line", "same-origin\r\nx");
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\r\n]/);
  });

  it("remembers a bounded number of values", () => {
    const { lines, log } = make(3);
    for (let i = 0; i < 50; i += 1) log.note(`https://v${String(i)}.example`, undefined);
    expect(lines).toHaveLength(50); // every new value is logged once, but memory stays small
    // the oldest were forgotten, so the first value may be logged again; the newest may not
    expect(log.note("https://v49.example", undefined)).toBe(false);
  });
});
