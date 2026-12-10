#!/usr/bin/env node
import { run } from "./cli.js";

// Quitting a pipe early (gatekeeper simulate ... | head) is not an error.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0);
  throw e;
});

const code = await run(process.argv.slice(2), {
  out: (line) => {
    process.stdout.write(`${line}\n`);
  },
  err: (line) => {
    process.stderr.write(`${line}\n`);
  },
  env: process.env,
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
});
process.exitCode = code;
