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

// Numbers on the website's Dashboard page and in the interview notes
{
  const routeSection = /\n## Routes\n([\s\S]*?)\n## /.exec(
    "\n" + read("docs/DASHBOARD-API.md") + "\n## ",
  );
  const routes =
    routeSection === null
      ? 0
      : routeSection[1].split("\n").filter((l) => l.startsWith("| `")).length;
  const migrations = readdirSync(join(root, "packages/db/migrations")).filter((f) =>
    /^\d{4}_.+\.sql$/.test(f),
  ).length;
  const facts = { routes, migrations, adrs: adrCount };
  const dash = read("site/dashboard.html");
  for (const [name, actual] of Object.entries(facts)) {
    const m = new RegExp(`data-fact="${name}">(\\d+)<`).exec(dash);
    if (m === null) problems.push(`site/dashboard.html has no data-fact="${name}" number`);
    else if (Number(m[1]) !== actual)
      problems.push(
        `site/dashboard.html says ${m[1]} for ${name} but the repository has ${String(actual)}`,
      );
  }
  const notes = read("docs/INTERVIEW-NOTES.md");
  const adrClaim = /\|\s*(\d+) architecture decision records/.exec(notes);
  if (adrClaim !== null && Number(adrClaim[1]) !== adrCount)
    problems.push(
      `docs/INTERVIEW-NOTES.md says ${adrClaim[1]} decision records but docs/adr has ${String(adrCount)}`,
    );
  const migClaim = /\|\s*(\d+) database migrations/.exec(notes);
  if (migClaim !== null && Number(migClaim[1]) !== migrations)
    problems.push(
      `docs/INTERVIEW-NOTES.md says ${migClaim[1]} migrations but packages/db has ${String(migrations)}`,
    );
}

// Guest limits: the numbers in the guest documentation come from the one place they are set.
{
  const policy = read("packages/control-plane/src/guest-policy.ts");
  const num = (name) =>
    Number(new RegExp(`${name}:\\s*([\\d_]+)`).exec(policy)?.[1]?.replaceAll("_", ""));
  const L = {
    projects: num("projects"),
    rules: num("rules"),
    keys: num("keys"),
    listEntries: num("listEntries"),
  };
  const wants = {
    "docs/adr/022-guest-organizations.md": [
      `at most ${L.projects} projects, ${L.rules} rules, ${L.keys} active API keys and ${L.listEntries} allow and deny list entries`,
    ],
    "docs/DASHBOARD-API.md": [
      `**${L.projects} projects, ${L.rules} rules, ${L.keys} active keys and ${L.listEntries} list entries.**`,
    ],
    "docs/THREAT-MODEL.md": [
      `(${L.projects} projects, ${L.rules} rules, ${L.keys} keys, ${L.listEntries} list entries)`,
    ],
    "site/dashboard.html": [
      `Up to ${L.projects} projects, ${L.rules} rules, ${L.keys} test keys and ${L.listEntries} list`,
    ],
  };
  for (const [file, phrases] of Object.entries(wants)) {
    const text = read(file).replace(/\s+/g, " ");
    for (const phrase of phrases)
      if (!text.includes(phrase.replace(/\s+/g, " ")))
        problems.push(`${file} does not state the guest limits from guest-policy.ts: "${phrase}"`);
  }
  if (Object.values(L).some((n) => !Number.isInteger(n)))
    problems.push(
      "could not read the guest limits from packages/control-plane/src/guest-policy.ts",
    );
}

// "How it runs: what lives where": three pages carry it, and the README contents links to it.
{
  const title = "How it runs: what lives where";
  for (const file of ["README.md", "docs/APPLICATION-GUIDE.md", "site/architecture.html"])
    if (!read(file).includes(title)) problems.push(`${file} is missing the section "${title}"`);
  if (!read("README.md").includes("(#how-it-runs-what-lives-where)"))
    problems.push("README.md contents does not link to #how-it-runs-what-lives-where");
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
