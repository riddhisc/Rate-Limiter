import { access, writeFile } from "node:fs/promises";
import type { Args } from "./args.js";
import { UsageError, type Io } from "./io.js";

export const INIT_USAGE =
  "gatekeeper init [--out gatekeeper.rules.json] [--project my-app] [--force]";

export function starterRules(projectId: string): unknown {
  return {
    projects: [
      {
        id: projectId,
        name: projectId,
        version: 1,
        failMode: "open",
        trustedProxyDepth: 1,
        allowlist: [],
        denylist: [],
        rules: [
          {
            id: "login",
            routes: ["/login", "/api/login"],
            methods: ["POST"],
            algorithm: "fixed_window",
            limit: 5,
            windowMs: 60_000,
            penalty: {
              challengeAfter: 2,
              banAfter: 5,
              decayMs: 600_000,
              banLadderMs: [60_000, 600_000, 3_600_000],
            },
          },
          {
            id: "api-default",
            routes: ["/api/*"],
            algorithm: "sliding_window_counter",
            limit: 100,
            windowMs: 60_000,
          },
        ],
      },
    ],
  };
}

export async function init(args: Args, io: Io): Promise<number> {
  const out = args.str("out") ?? "gatekeeper.rules.json";
  const project = args.str("project") ?? "my-app";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(project))
    throw new UsageError("--project must match [A-Za-z0-9_-]{1,64}");
  if (!args.has("force")) {
    const exists = await access(out).then(
      () => true,
      () => false,
    );
    if (exists) throw new UsageError(`${out} already exists (use --force to overwrite)`);
  }
  await writeFile(out, `${JSON.stringify(starterRules(project), null, 2)}\n`, "utf8");
  io.out(`Wrote ${out} with a login rule and a default API rule.`);
  io.out("");
  io.out("Next:");
  io.out(`  gatekeeper validate ${out}`);
  io.out(`  gatekeeper simulate ${out} --rule login --pattern attack`);
  io.out("  gatekeeper doctor --url https://your-api --key <api key>");
  return 0;
}
