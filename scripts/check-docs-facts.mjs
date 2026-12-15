#!/usr/bin/env node
// Keeps counts in the docs honest. Every number checked here is derived from the repository:
//   - the number of architecture decision records, as written on the website and listed in the index;
//   - the "Test files" column of the test tables in README.md and docs/APPLICATION-GUIDE.md.
// Run by `pnpm lint`. It prints what is wrong and exits 1; it never rewrites anything.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(import.meta.url), "..", "..");
const read = (file) => readFileSync(join(root, file), "utf8");
const problems = [];

const SKIP = new Set(["node_modules", "dist", ".next", ".out", ".turbo", "coverage"]);
function countTestFiles(dir) {
  let n = 0;
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) n += countTestFiles(path);
    else if (/\.test\.(ts|tsx|mjs|js)$/.test(name)) n += 1;
  }
  return n;
}

const ONES = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
function words(n) {
  if (n < 20) return ONES[n];
  if (n >= 100) return String(n);
  return TENS[Math.floor(n / 10)] + (n % 10 === 0 ? "" : `-${ONES[n % 10]}`);
}

// Architecture decision records
const adrFiles = readdirSync(join(root, "docs/adr")).filter((f) => /^\d{3}-.+\.md$/.test(f));
const adrCount = adrFiles.length;
const site = read("site/index.html");
const claimed = /([A-Za-z-]+) short write-ups/.exec(site);
if (claimed === null) problems.push('site/index.html no longer says "<number> short write-ups"');
else if (claimed[1].toLowerCase() !== words(adrCount))
  problems.push(
    `site/index.html says "${claimed[1]} short write-ups" but docs/adr has ${String(adrCount)} records (${words(adrCount)})`,
  );
const adrIndex = read("docs/adr/README.md");
for (const file of adrFiles) {
  const id = `ADR-${file.slice(0, 3)}:`;
  if (!adrIndex.includes(id)) problems.push(`docs/adr/README.md does not list ${id} (${file})`);
}

// Test tables: | `path` | number | ... |
for (const file of ["README.md", "docs/APPLICATION-GUIDE.md"]) {
  let rows = 0;
  for (const line of read(file).split("\n")) {
    const m = /^\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|/.exec(line);
    if (m === null || !existsSync(join(root, m[1])) || !statSync(join(root, m[1])).isDirectory())
      continue;
    rows += 1;
    const actual = countTestFiles(join(root, m[1]));
    if (actual !== Number(m[2]))
      problems.push(`${file}: ${m[1]} lists ${m[2]} test files but has ${String(actual)}`);
  }
  if (rows === 0) problems.push(`${file}: no test table rows found (did the table format change?)`);
}

if (problems.length > 0) {
  console.error(`docs facts: ${String(problems.length)} problem(s)`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`docs facts ok (${String(adrCount)} ADRs)`);
