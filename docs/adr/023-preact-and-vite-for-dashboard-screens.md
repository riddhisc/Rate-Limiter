# ADR-023: Preact and Vite for dashboard screens

Status: Accepted (2026-12-24).

## Context
The dashboard screens started as framework-free strict TypeScript compiled by plain `tsc` into `dist/web/app/*.js`. As forms, multi-step flows (two-step sign-in, recovery codes, one-time API key display), and stateful editors (rules, lists, settings) grew, manual DOM updates and cleanup became harder to maintain and reason about.

## Decision
Use **Preact** and **Vite** (strict TypeScript, no `any`) for the dashboard's interactive screens, while keeping the strict Content Security Policy and exact-path static serving unchanged:

- **Screen code** lives in `apps/dashboard/web/preact/src/` and is bundled by Vite (`apps/dashboard/vite.config.mjs`) to a single fixed ES module: `dist/web/preact/preact.js`, served at `/preact.js` with ETag/`304` and `cache-control: no-cache`.
- **Shared modules and shell** remain plain TypeScript in `apps/dashboard/web/src/app/` (`api.ts`, `config.ts`, `dom.ts`, `guest.ts`, `layout.ts`, `overview.ts` dispatcher, `router.ts`, `rules.ts` presets/types, `state.ts`), compiled by `tsc -p web/tsconfig.json` into `dist/web/app/*.js`.
- **Single instance of shared state:** `vite.config.mjs` marks `/paths.js` and `/^\/app\/[a-z][a-z-]*\.js$/` as external so `preact.js` imports the exact same runtime module instances as the plain TypeScript shell (matching only served URL paths, not filesystem paths like Docker's `/app/node_modules`).
- **Unmount lifecycle:** `layout.ts` tracks mounted Preact hosts in a `Map` via `registerPreactHost()`. `mount()` snapshots hosts inside `#app` before `replaceChildren()` and unmounts only those that are no longer inside `#app` afterwards, so newly rendered sections passed into `mount()` stay mounted and leaving a screen cleans up its tree and timers.
- **No production runtime dependency:** `preact`, `@preact/preset-vite`, and `vite` are `devDependencies` bundled at build time and are not installed in the Docker image (`pnpm deploy --prod` ships `dist`, `public`, `data`, and production dependencies only).
- **Strict CSP preserved:** no inline scripts or styles, no `eval`, no CDN, and no `innerHTML` or `dangerouslySetInnerHTML` in repository source (tests scan `web/preact/src/` and `dist/web/app/`, and check `preact.js` for `eval(`, `new Function`, `document.write`, and non-`http://www.w3.org/` URLs).

## Trade-offs
- **Cleaner state handling at the cost of a larger download and extra dependencies:** stateful screens (auth, orgs, overview, settings/keys, rules, lists, security) use declarative components and local `useState`, keeping one-time secrets (API keys, MFA setup keys, recovery codes) strictly in component memory that clears on unmount. The cost is an extra `preact.js` bundle (`49.08 kB`, `15.58 kB` gzip) and three new build-time dependencies (`preact`, `@preact/preset-vite`, and `vite`) to keep updated.
- **Two build steps instead of one:** `build:web` runs both `tsc -p web/tsconfig.json` and `vite build --config vite.config.mjs`, with separate `tsconfig.json` files (`web/tsconfig.json` and `web/preact/tsconfig.json`).
- **Mixed boundary while shell stays plain TS:** `mountPreact()` wraps full Preact screens in a single unclassed host `<div>` inside `<main>`, while embedded cards render directly into `<section class="card">`.
- **Vendor runtime string scanning:** Preact's own minified runtime references `innerHTML` and `dangerouslySetInnerHTML` internally, so those two names are enforced on our source rather than on the built vendor bundle.
