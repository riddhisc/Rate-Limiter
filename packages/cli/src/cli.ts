import { parseArgs } from "./args.js";
import { doctor, DOCTOR_USAGE } from "./doctor.js";
import { init, INIT_USAGE } from "./init.js";
import { UsageError, type Io } from "./io.js";
import { simulate, SIMULATE_USAGE } from "./simulate.js";
import { validate, VALIDATE_USAGE } from "./validate.js";

export const VERSION = "0.1.0";

const HELP = `gatekeeper ${VERSION}

Usage:
  ${INIT_USAGE}
  ${VALIDATE_USAGE}
  ${SIMULATE_USAGE}
  ${DOCTOR_USAGE}

Exit codes: 0 fine, 1 problems found, 2 wrong usage.`;

/** Runs one command and returns the process exit code. Never throws for expected failures. */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.out(HELP);
        return command === undefined ? 2 : 0;
      case "--version":
      case "-v":
        io.out(VERSION);
        return 0;
      case "init":
        return await init(parseArgs(rest, { value: ["out", "project"], bool: ["force"] }), io);
      case "validate":
        return await validate(parseArgs(rest, { value: [], bool: ["json"] }), io);
      case "simulate":
        return await simulate(
          parseArgs(rest, {
            value: [
              "project",
              "rule",
              "pattern",
              "rate",
              "subjects",
              "duration",
              "plan",
              "traffic",
            ],
            bool: ["json"],
          }),
          io,
        );
      case "doctor":
        return await doctor(
          parseArgs(rest, { value: ["url", "key", "ops-token", "timeout"], bool: ["json"] }),
          io,
        );
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`gatekeeper: ${e.message}`);
      io.err("Run gatekeeper --help for usage.");
      return 2;
    }
    throw e;
  }
}
