// Checks the packed npm packages before they are published.
//   node scripts/check-packs.mjs <folder with the .tgz files>   check real packs
//   node scripts/check-packs.mjs --self-test                    prove the checks catch each mistake
// A published version can never be changed, so a bad tarball has to be stopped here.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CORE = "@riddhisc/gatekeeper-core";
const SDK = "@riddhisc/gatekeeper-sdk";

const tar = (args) => execFileSync("tar", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const list = (file) =>
  tar(["-tzf", file])
    .split("\n")
    .map((l) => l.trim().replace(/^\.\//, ""))
    .filter((l) => l !== "" && !l.endsWith("/"));
const read = (file, path) => tar(["-xOzf", file, path]);

// Files that must never be inside a package.
const FORBIDDEN = [
  [/^package\/src\//, "source folder"],
  [/\.(test|spec)\.[cm]?[jt]sx?(\.map)?$/, "test file"],
  [/\.test\.d\.ts$/, "test file"],
  [/(^|\/)__tests__\//, "test folder"],
  [/(^|\/)\.env(\.|$)/, ".env file"],
  [/(^|\/)\.npmrc$/, ".npmrc file"],
  [/\.(pem|key|p12|pfx)$/, "key file"],
  [/(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/, "ssh key"],
];
// A source map that names a path on the build machine leaks it and cannot work anywhere else.
const ABSOLUTE = /^(\/|[A-Za-z]:[\\/]|file:)|(^|[\\/])(home|Users|runner|work)[\\/]/;

/** Returns a list of problems for one packed package, and its parsed package.json. */
export function checkTarball(file) {
  const problems = [];
  const files = list(file);
  let pkg;
  try {
    pkg = JSON.parse(read(file, "package/package.json"));
  } catch {
    return { problems: [`${file}: no readable package/package.json`], pkg: undefined, files };
  }
  const name = pkg.name ?? file;
  const raw = read(file, "package/package.json");
  if (raw.includes("workspace:"))
    problems.push(`${name}: package.json still contains "workspace:" (it would not install)`);
  for (const path of files)
    for (const [pattern, what] of FORBIDDEN)
      if (pattern.test(path)) problems.push(`${name}: ${what} in the package: ${path}`);
  for (const path of files.filter((p) => p.endsWith(".map"))) {
    let map;
    try {
      map = JSON.parse(read(file, path));
    } catch {
      problems.push(`${name}: unreadable source map ${path}`);
      continue;
    }
    const named = [...(map.sources ?? []), ...(map.sourceRoot ? [map.sourceRoot] : [])];
    const bad = named.find((s) => ABSOLUTE.test(String(s)));
    if (bad !== undefined)
      problems.push(`${name}: source map ${path} names an absolute path: ${bad}`);
  }
  return { problems, pkg, files };
}

/** Checks every .tgz in a folder, and that the SDK pins core to exactly core's version. */
export function checkFolder(dir) {
  const tarballs = readdirSync(dir)
    .filter((f) => f.endsWith(".tgz"))
    .map((f) => join(dir, f));
  const problems = [];
  const byName = new Map();
  const counts = new Map();
  for (const file of tarballs) {
    const result = checkTarball(file);
    problems.push(...result.problems);
    const name = result.pkg?.name;
    if (name === undefined) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    byName.set(name, result);
  }
  // Exactly the two packages, one tarball each: what is checked is what gets published.
  for (const [name, count] of counts) {
    if (count > 1)
      problems.push(`${String(count)} tarballs of ${name} in ${dir}; expected exactly one`);
    if (name !== CORE && name !== SDK) problems.push(`unexpected package ${name} in ${dir}`);
  }
  const core = byName.get(CORE);
  const sdk = byName.get(SDK);
  if (core === undefined) problems.push(`no packed ${CORE} in ${dir}`);
  if (sdk === undefined) problems.push(`no packed ${SDK} in ${dir}`);
  if (core?.pkg !== undefined && sdk?.pkg !== undefined) {
    const wanted = sdk.pkg.dependencies?.[CORE];
    if (wanted !== core.pkg.version)
      problems.push(
        `${SDK} depends on ${CORE} "${String(wanted)}", which is not exactly core's version ${core.pkg.version}`,
      );
  }
  return { problems, byName };
}

function report(dir) {
  const { problems, byName } = checkFolder(dir);
  for (const [name, { pkg, files }] of byName) {
    console.log(`\n${name}@${pkg.version}: ${String(files.length)} files`);
    for (const f of files) console.log(`  ${f}`);
  }
  if (problems.length > 0) {
    console.error(`\n${String(problems.length)} problem(s):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log("\npacked packages look right");
}

// ---- self-test: every rule above must fail on a deliberately broken package ----------------------
function build(root, name, { version = "1.0.0", deps, extra = {} }) {
  const dir = join(root, name.replace(/\W/g, "_"));
  mkdirSync(join(dir, "package", "dist"), { recursive: true });
  const pkg = { name, version, ...(deps === undefined ? {} : { dependencies: deps }) };
  writeFileSync(join(dir, "package", "package.json"), JSON.stringify(pkg));
  writeFileSync(join(dir, "package", "dist", "index.js"), "export {};\n");
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(join(dir, "package", path, ".."), { recursive: true });
    writeFileSync(join(dir, "package", path), content);
  }
  const tgz = join(root, `${name.replace(/\W/g, "_")}-${version}.tgz`);
  tar(["-czf", tgz, "-C", dir, "package"]);
  return tgz;
}

function selfTest() {
  const root = mkdtempSync(join(tmpdir(), "check-packs-"));
  let failures = 0;
  const expect = (label, condition) => {
    console.log(`${condition ? "ok  " : "FAIL"} ${label}`);
    if (!condition) failures += 1;
  };
  const problemsFor = (name, options) =>
    checkTarball(build(root, name, options)).problems.join("\n");
  const good = { deps: undefined };
  try {
    expect("a clean package passes", problemsFor("@x/clean", good) === "");
    expect(
      "workspace: is caught",
      /workspace:/.test(problemsFor("@x/a", { deps: { "@x/b": "workspace:*" } })),
    );
    expect(
      "a src folder is caught",
      /source folder/.test(problemsFor("@x/b", { extra: { "src/index.ts": "x" } })),
    );
    expect(
      "a test file is caught",
      /test file/.test(problemsFor("@x/c", { extra: { "dist/a.test.js": "x" } })),
    );
    expect("a .env is caught", /\.env/.test(problemsFor("@x/d", { extra: { ".env": "S=1" } })));
    expect(
      "an absolute source map path is caught",
      /absolute path/.test(
        problemsFor("@x/e", {
          extra: {
            "dist/index.js.map": JSON.stringify({
              version: 3,
              sources: ["/home/runner/work/x.ts"],
            }),
          },
        }),
      ),
    );
    expect(
      "a relative source map path passes",
      problemsFor("@x/f", {
        extra: { "dist/index.js.map": JSON.stringify({ version: 3, sources: ["../src/x.ts"] }) },
      }) === "",
    );

    const folder = (core, sdkDep) => {
      const dir = mkdtempSync(join(root, "pair-"));
      for (const options of [
        { name: CORE, version: core },
        { name: SDK, version: "1.0.0", deps: { [CORE]: sdkDep } },
      ])
        copyFileSync(
          build(root, options.name, options),
          join(dir, `${options.name.replace(/\W/g, "_")}.tgz`),
        );
      return checkFolder(dir).problems.join("\n");
    };
    const packed = (...files) => {
      const dir = mkdtempSync(join(root, "set-"));
      for (const [i, file] of files.entries()) copyFileSync(file, join(dir, `${String(i)}.tgz`));
      return checkFolder(dir).problems.join("\n");
    };
    const goodSdk = () => build(root, SDK, { version: "1.0.0", deps: { [CORE]: "1.0.0" } });
    expect(
      "two tarballs of the same package are caught",
      /2 tarballs of @riddhisc\/gatekeeper-core/.test(
        packed(
          build(root, CORE, { version: "1.0.0" }),
          build(root, CORE, { version: "1.0.0", extra: { "dist/other.js": "x" } }),
          goodSdk(),
        ),
      ),
    );
    expect(
      "a missing sdk tarball is caught",
      /no packed @riddhisc\/gatekeeper-sdk/.test(packed(build(root, CORE, { version: "1.0.0" }))),
    );
    expect(
      "a missing core tarball is caught",
      /no packed @riddhisc\/gatekeeper-core/.test(packed(goodSdk())),
    );
    expect(
      "a third, unexpected package is caught",
      /unexpected package @x\/extra/.test(
        packed(build(root, CORE, { version: "1.0.0" }), goodSdk(), build(root, "@x/extra", {})),
      ),
    );
    expect("sdk pinned to core's exact version passes", folder("1.0.0", "1.0.0") === "");
    expect(
      "a range for core is caught",
      /not exactly core's version/.test(folder("1.0.0", "^1.0.0")),
    );
    expect(
      "a different core version is caught",
      /not exactly core's version/.test(folder("1.0.1", "1.0.0")),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
  console.log("self-test passed");
}

const arg = process.argv[2];
if (arg === "--self-test") selfTest();
else if (arg !== undefined && !arg.startsWith("-") && process.argv[1]?.endsWith("check-packs.mjs"))
  report(arg);
else if (process.argv[1]?.endsWith("check-packs.mjs")) {
  console.error("usage: node scripts/check-packs.mjs <folder> | --self-test");
  process.exit(2);
}
