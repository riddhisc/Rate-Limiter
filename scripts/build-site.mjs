// Builds the static GitHub Pages site into site-dist/.
// The simulator in the page runs the real core limiter code (compiled output of packages/core).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const coreDist = "packages/core/dist";
const out = "site-dist";

for (const f of ["simulate.js", "memory-limiter.js", "types.js", "keys.js"]) {
  if (!existsSync(`${coreDist}/${f}`))
    throw new Error(`missing ${coreDist}/${f}: run the core build first`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/core`, { recursive: true });
for (const f of ["simulate.js", "memory-limiter.js", "types.js"])
  cpSync(`${coreDist}/${f}`, `${out}/core/${f}`);

// keys.js hashes with node:crypto, which browsers lack. The simulator only needs the key names to be
// unique per subject, so the browser copy uses the subject text instead of a hash.
const keys = readFileSync(`${coreDist}/keys.js`, "utf8")
  .replace(/^import \{ createHash \} from "node:crypto";\r?\n/m, "")
  .replace(
    /const digest = createHash[^\n]*\n/,
    'const digest = encodeURIComponent(`${type}:${value}`).replace(/%/g, "_");\n',
  );
if (keys.includes("node:crypto") || keys.includes("createHash"))
  throw new Error("could not strip node:crypto from keys.js");
writeFileSync(`${out}/core/keys.js`, keys);

cpSync("site/index.html", `${out}/index.html`);
writeFileSync(`${out}/.nojekyll`, "");
console.log(`site built in ${out}/`);
