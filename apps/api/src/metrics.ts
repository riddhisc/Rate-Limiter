type Labels = Readonly<Record<string, string>>;

const esc = (v: string): string =>
  v.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
const fmt = (labels: Labels): string => {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${esc(v)}"`);
  return parts.length === 0 ? "" : `{${parts.join(",")}}`;
};

export class Counter {
  private readonly values = new Map<string, { labels: Labels; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  inc(labels: Labels = {}, by = 1): void {
    const key = JSON.stringify(Object.entries(labels).sort());
    const cur = this.values.get(key);
    if (cur === undefined) this.values.set(key, { labels, value: by });
    else cur.value += by;
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.values.values())
      lines.push(`${this.name}${fmt(labels)} ${String(value)}`);
    return lines.join("\n");
  }
}

export class Histogram {
  private readonly series = new Map<
    string,
    { labels: Labels; counts: number[]; sum: number; count: number }
  >();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets: readonly number[],
  ) {}

  observe(value: number, labels: Labels = {}): void {
    const key = JSON.stringify(Object.entries(labels).sort());
    let s = this.series.get(key);
    if (s === undefined) {
      s = { labels, counts: this.buckets.map(() => 0), sum: 0, count: 0 };
      this.series.set(key, s);
    }
    this.buckets.forEach((le, i) => {
      if (value <= le) s.counts[i] = (s.counts[i] ?? 0) + 1;
    });
    s.sum += value;
    s.count += 1;
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const s of this.series.values()) {
      this.buckets.forEach((le, i) => {
        lines.push(
          `${this.name}_bucket${fmt({ ...s.labels, le: String(le) })} ${String(s.counts[i] ?? 0)}`,
        );
      });
      lines.push(`${this.name}_bucket${fmt({ ...s.labels, le: "+Inf" })} ${String(s.count)}`);
      lines.push(`${this.name}_sum${fmt(s.labels)} ${String(s.sum)}`);
      lines.push(`${this.name}_count${fmt(s.labels)} ${String(s.count)}`);
    }
    return lines.join("\n");
  }
}

/** Tiny dependency-free Prometheus registry; the metric set is small and fixed. */
export class Metrics {
  readonly checks = new Counter("gatekeeper_checks_total", "Decisions made by /v1/check");
  readonly storeErrors = new Counter(
    "gatekeeper_store_errors_total",
    "Redis failures on the hot path",
  );
  readonly eventsDropped = new Counter(
    "gatekeeper_events_dropped_total",
    "Analytics events dropped under pressure",
  );
  readonly authFailures = new Counter("gatekeeper_auth_failures_total", "Rejected API keys");
  readonly checkDuration = new Histogram(
    "gatekeeper_check_duration_seconds",
    "Time spent deciding a check",
    [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 1],
  );

  render(): string {
    return (
      [this.checks, this.storeErrors, this.eventsDropped, this.authFailures, this.checkDuration]
        .map((m) => m.render())
        .join("\n") + "\n"
    );
  }
}
