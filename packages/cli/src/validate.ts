import type { Args } from "./args.js";
import { UsageError, type Io } from "./io.js";
import { checkRulesDocument, readJsonFile } from "./rules-file.js";

export const VALIDATE_USAGE = "gatekeeper validate <rules.json> [--json]";

export async function validate(args: Args, io: Io): Promise<number> {
  const file = args.positional[0];
  if (file === undefined) throw new UsageError(`missing rules file. Usage: ${VALIDATE_USAGE}`);
  const report = checkRulesDocument(await readJsonFile(file));
  const ok = report.errors.length === 0;
  if (args.has("json")) {
    io.out(
      JSON.stringify(
        {
          ok,
          rules: report.rules.length,
          errors: report.errors,
          warnings: report.warnings,
        },
        null,
        2,
      ),
    );
    return ok ? 0 : 1;
  }
  for (const e of report.errors) io.out(`error:   ${e}`);
  for (const w of report.warnings) io.out(`warning: ${w}`);
  io.out(
    ok
      ? `${file} is valid: ${String(report.rules.length)} rule(s).`
      : `${file} has ${String(report.errors.length)} error(s).`,
  );
  return ok ? 0 : 1;
}
