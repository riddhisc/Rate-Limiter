import { UsageError } from "./io.js";

export interface ArgSpec {
  /** Flags that take a value, without the leading dashes. */
  readonly value: readonly string[];
  /** Flags that are on or off. */
  readonly bool: readonly string[];
}

export class Args {
  constructor(
    readonly positional: readonly string[],
    private readonly flags: ReadonlyMap<string, string | true>,
  ) {}

  has(name: string): boolean {
    return this.flags.has(name);
  }

  str(name: string): string | undefined {
    const v = this.flags.get(name);
    return typeof v === "string" ? v : undefined;
  }

  /** A positive number, or the default when the flag is absent. */
  num(name: string, fallback: number): number {
    const raw = this.str(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0)
      throw new UsageError(`--${name} must be a positive number, got "${raw}"`);
    return n;
  }
}

export function parseArgs(argv: readonly string[], spec: ArgSpec): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (spec.bool.includes(name)) {
      if (eq !== -1) throw new UsageError(`--${name} does not take a value`);
      flags.set(name, true);
    } else if (spec.value.includes(name)) {
      let value: string | undefined;
      if (eq !== -1) value = arg.slice(eq + 1);
      else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          value = next;
          i += 1;
        }
      }
      if (value === undefined || value === "") throw new UsageError(`--${name} needs a value`);
      flags.set(name, value);
    } else {
      throw new UsageError(`unknown option --${name}`);
    }
  }
  return new Args(positional, flags);
}
